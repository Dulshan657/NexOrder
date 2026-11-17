import { describe, it, expect } from 'vitest'
import {
  dispatchedAtFromHistory,
  exportFingerprint,
  isExportEligible,
} from '../../supabase/functions/_shared/accountingExport/eligibility'
import { line, order } from './fixtures'

const NOT_BATCHED = { inOpenBatch: false }

describe('isExportEligible', () => {
  it('only dispatched or delivered, picked, unbatched orders', () => {
    for (const status of ['dispatched', 'delivered']) {
      expect(isExportEligible(order({ status }), NOT_BATCHED), status).toBe(true)
    }
    for (const status of ['processing', 'processed', 'picked', 'packed', 'cancelled']) {
      expect(isExportEligible(order({ status }), NOT_BATCHED), status).toBe(false)
    }
    // Picked, but nothing left the building: nothing to bill.
    expect(isExportEligible(order({ lines: [line({ pickedQty: 0 })] }), NOT_BATCHED)).toBe(false)
    expect(isExportEligible(order({ lines: [] }), NOT_BATCHED)).toBe(false)
    // Never picked in NexOrder: it bills what was ordered.
    expect(
      isExportEligible(order({ wentThroughPicking: false, lines: [line({ pickedQty: 0 })] }), NOT_BATCHED),
    ).toBe(true)
    expect(isExportEligible(order({ wentThroughPicking: false, lines: [] }), NOT_BATCHED)).toBe(false)
    // Already in a batch nobody has released.
    expect(isExportEligible(order(), { inOpenBatch: true })).toBe(false)
  })

  it('never a QuickBooks-imported order', () => {
    // It came FROM the accounting system (NX-0026/0029); sending it back bills twice.
    expect(isExportEligible(order({ qbInvoiceNumber: 'INV-5521' }), NOT_BATCHED)).toBe(false)
    expect(isExportEligible(order({ qbInvoiceNumber: null }), NOT_BATCHED)).toBe(true)
  })
})

describe('isExportEligible (cutover)', () => {
  it('honours the cutover date in Sydney time', () => {
    const since = '2026-11-04'
    // 2026-11-03T13:30Z is 00:30 on 4 November in Sydney (AEDT, +11): on the day, so in.
    expect(isExportEligible(order({ dispatchedAt: '2026-11-03T13:30:00Z' }), { inOpenBatch: false, since })).toBe(true)
    // 2026-11-03T12:30Z is 23:30 on 3 November in Sydney: the day before, so out.
    expect(isExportEligible(order({ dispatchedAt: '2026-11-03T12:30:00Z' }), { inOpenBatch: false, since })).toBe(false)
    // No dispatch recorded: the order date decides.
    expect(
      isExportEligible(order({ dispatchedAt: null, orderDate: '2026-11-10T00:00:00Z' }), { inOpenBatch: false, since }),
    ).toBe(true)
    expect(
      isExportEligible(order({ dispatchedAt: null, orderDate: '2026-10-01T00:00:00Z' }), { inOpenBatch: false, since }),
    ).toBe(false)
    // Blank: no limit.
    expect(isExportEligible(order({ dispatchedAt: '2020-01-01T00:00:00Z' }), { inOpenBatch: false, since: null })).toBe(true)
  })
})

describe('exportFingerprint', () => {
  it('changes on qty, price, tax code or cancellation only', () => {
    const base = exportFingerprint(order())
    expect(exportFingerprint(order())).toBe(base)

    expect(exportFingerprint(order({ lines: [line({ pickedQty: 4 })] }))).not.toBe(base)
    expect(exportFingerprint(order({ lines: [line({ unitPrice: '12.49' })] }))).not.toBe(base)
    expect(exportFingerprint(order({ lines: [line({ taxCode: 'GST Free' })] }))).not.toBe(base)
    expect(exportFingerprint(order({ status: 'cancelled' }))).not.toBe(base)
    // A never-picked order bills its ordered quantity, so that is what it signs.
    const unpicked = order({ wentThroughPicking: false, lines: [line({ pickedQty: 0 })] })
    expect(exportFingerprint({ ...unpicked, lines: [line({ pickedQty: 0, orderedQty: 6 })] })).not.toBe(
      exportFingerprint(unpicked),
    )

    // Moving from dispatched to delivered changes nothing billable.
    expect(exportFingerprint(order({ status: 'delivered' }))).toBe(base)
    // Neither does a renamed customer, nor the price's spelling.
    expect(
      exportFingerprint(order({ customer: { name: 'Renamed', abn: null, billingEmail: null } })),
    ).toBe(base)
    expect(exportFingerprint(order({ lines: [line({ unitPrice: 12.5 })] }))).toBe(base)
    // Nor the order its lines arrive in.
    const two = [line({ orderItemId: 1 }), line({ orderItemId: 2, sku: 'B' })]
    expect(exportFingerprint(order({ lines: [...two].reverse() }))).toBe(
      exportFingerprint(order({ lines: two })),
    )
  })
})

describe('dispatchedAtFromHistory', () => {
  it('reads the first dispatched entry, falling back to delivered', () => {
    expect(
      dispatchedAtFromHistory([
        { status: 'processing', timestamp: '2026-11-01T00:00:00Z' },
        { status: 'dispatched', timestamp: '2026-11-04T01:00:00Z' },
        { status: 'delivered', timestamp: '2026-11-05T01:00:00Z' },
      ]),
    ).toBe('2026-11-04T01:00:00Z')
    expect(
      dispatchedAtFromHistory([{ status: 'delivered', timestamp: '2026-11-05T01:00:00Z' }]),
    ).toBe('2026-11-05T01:00:00Z')
    expect(dispatchedAtFromHistory(null)).toBeNull()
    expect(dispatchedAtFromHistory([{ status: 'processing', timestamp: 'x' }])).toBeNull()
  })
})

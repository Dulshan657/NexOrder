import { describe, it, expect } from 'vitest'
import { buildExportRows } from '../../supabase/functions/_shared/accountingExport/buildRows'
import { line, order } from './fixtures'

describe('buildExportRows', () => {
  it('uses the picked quantity, not the ordered quantity', () => {
    // A short pick: 10 ordered, 7 left the building. The customer is billed for 7.
    const rows = buildExportRows([order({ lines: [line({ orderedQty: 10, pickedQty: 7 })] })])
    expect(rows).toHaveLength(1)
    expect(rows[0].quantity).toBe(7)
    expect(rows[0].lineTotalCents).toBe(7 * 1250)
  })

  it('omits a line with nothing picked', () => {
    const rows = buildExportRows([
      order({
        lines: [
          line({ orderItemId: 1, sku: 'A', pickedQty: 2 }),
          line({ orderItemId: 2, sku: 'B', pickedQty: 0 }),
        ],
      }),
    ])
    expect(rows.map((r) => r.sku)).toEqual(['A'])
  })

  it('bills the ordered quantity on an order never picked', () => {
    // No warehouse module, or picking skipped: NexOrder holds no pick record, so
    // the ordered quantity is the only quantity there is.
    const rows = buildExportRows([
      order({
        wentThroughPicking: false,
        lines: [
          line({ orderItemId: 1, sku: 'A', orderedQty: 4, pickedQty: 0 }),
          line({ orderItemId: 2, sku: 'B', orderedQty: 2, pickedQty: 0, unitPrice: '3.05' }),
        ],
      }),
    ])
    expect(rows.map((r) => [r.sku, r.quantity, r.lineTotalCents])).toEqual([
      ['A', 4, 5000],
      ['B', 2, 610],
    ])
  })

  it('computes line totals in integer cents', () => {
    // 3 × 1.10 is 3.3000000000000003 in floating point.
    const rows = buildExportRows([order({ lines: [line({ pickedQty: 3, unitPrice: '1.10' })] })])
    expect(rows[0].unitPriceCents).toBe(110)
    expect(rows[0].lineTotalCents).toBe(330)
    // PostgREST hands NUMERIC back as a string or a number depending on the path.
    const fromNumber = buildExportRows([order({ lines: [line({ pickedQty: 3, unitPrice: 0.29 })] })])
    expect(fromNumber[0].lineTotalCents).toBe(87)
  })

  it("carries each product's tax code", () => {
    const rows = buildExportRows([
      order({
        lines: [
          line({ orderItemId: 1, sku: 'BREAD', taxCode: 'GST Free' }),
          line({ orderItemId: 2, sku: 'FOIL', taxCode: 'GST' }),
        ],
      }),
    ])
    expect(rows.map((r) => [r.sku, r.taxCode])).toEqual([
      ['BREAD', 'GST Free'],
      ['FOIL', 'GST'],
    ])
  })

  it('repeats the order and customer fields on every line', () => {
    const rows = buildExportRows([
      order({ lines: [line({ orderItemId: 1 }), line({ orderItemId: 2, sku: 'SKU-002' })] }),
    ])
    expect(rows).toHaveLength(2)
    for (const r of rows) {
      expect(r.orderNumber).toBe('ORD-1001')
      expect(r.customerName).toBe('Test Bistro')
      expect(r.customerAbn).toBe('12345678901')
      expect(r.billingEmail).toBe('accounts@example.test')
    }
  })

  it('keeps orders in input order and lines in order-item order', () => {
    const rows = buildExportRows([
      order({ id: 'ORD-2', lines: [line({ orderItemId: 9, sku: 'Z' }), line({ orderItemId: 3, sku: 'Y' })] }),
      order({ id: 'ORD-1', lines: [line({ orderItemId: 1, sku: 'X' })] }),
    ])
    expect(rows.map((r) => `${r.orderNumber}/${r.sku}`)).toEqual(['ORD-2/Y', 'ORD-2/Z', 'ORD-1/X'])
  })
})

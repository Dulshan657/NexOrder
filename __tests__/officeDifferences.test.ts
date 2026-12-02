import { describe, expect, it, vi } from 'vitest'

// The shared module is Deno code: its URL import is stubbed so the logic runs here.
vi.mock('https://esm.sh/@supabase/supabase-js@2.103.0', () => ({}))

import { listOfficeDifferences, resolveOfficeDifference } from '../supabase/functions/_shared/officeDifferences'
import { toOfficeDifferences, type OfficeDifferencesPayload } from '../lib/officeDifferences'

type Row = Record<string, any>

const NOW = new Date('2026-11-30T10:00:00.000Z')
const DAYS = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString()

/**
 * A fake service-role client. Filters are applied for real, so the module's own
 * query decides which rows it sees and which it changes.
 */
function fakeAdmin(tables: Record<string, Row[]>) {
  const writes: Array<{ table: string; values: Row }> = []
  const from = vi.fn((table: string) => {
    const preds: Array<(r: Row) => boolean> = []
    let patch: Row | null = null
    let inserted: Row | null = null
    const q: any = {
      select: () => q,
      order: () => q,
      limit: () => q,
      // A jsonb column is matched by its JSON text, as PostgREST does.
      eq: (c: string, v: unknown) => (preds.push((r) => (r[c] !== null && typeof r[c] === 'object' ? JSON.stringify(r[c]) === v : r[c] === v)), q),
      is: (c: string, v: null) => (preds.push((r) => (r[c] ?? null) === v), q),
      not: (c: string, op: string, v: null) => (preds.push((r) => (r[c] ?? null) !== v), q),
      in: (c: string, vs: unknown[]) => (preds.push((r) => vs.includes(r[c])), q),
      // Only the shape the module uses: "col.is.null,col.gte.<iso>"
      or: (expr: string) => {
        const [a, b] = expr.split(',')
        const col = a.split('.')[0]
        const since = b.split('.gte.')[1]
        preds.push((r) => r[col] == null || String(r[col]) >= since)
        return q
      },
      update: (values: Row) => ((patch = values), q),
      insert: (values: Row) => ((inserted = values), q),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        if (inserted) {
          writes.push({ table, values: inserted })
          return Promise.resolve({ data: null, error: null }).then(resolve, reject)
        }
        const rows = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)))
        if (patch) {
          for (const r of rows) Object.assign(r, patch)
          writes.push({ table, values: patch })
        }
        return Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null }).then(resolve, reject)
      },
    }
    return q
  })
  return { client: { from } as any, writes }
}

const tablesFixture = () => ({
  pick_differences: [
    { id: 1, order_id: 'QB-INV-2', order_item_id: 10, product_id: 334, location_id: null, kind: 'short', ordered_qty: 3, picked_qty: 1, unrecorded_qty_base: 0, recount_needed: false, note: null, resolved_at: null, resolved_by: null, created_at: DAYS(1) },
    { id: 2, order_id: 'QB-INV-5', order_item_id: 11, product_id: 259, location_id: 501, kind: 'unrecorded_stock', ordered_qty: 2, picked_qty: 2, unrecorded_qty_base: 6, recount_needed: true, note: null, resolved_at: null, resolved_by: null, created_at: DAYS(2) },
    { id: 3, order_id: 'QB-INV-2', order_item_id: 12, product_id: 259, location_id: null, kind: 'short', ordered_qty: 1, picked_qty: 0, unrecorded_qty_base: 0, recount_needed: false, note: 'old', resolved_at: DAYS(45), resolved_by: 'u0', created_at: DAYS(50) },
  ],
  qb_invoice_imports: [
    { invoice_number: 'INV-3', order_id: 'QB-INV-3', imported_at: DAYS(3), flag_resolved_at: null,
      flagged_change: [{ kind: 'altered', productId: 330, qbProductName: 'QB Chutney', from: { quantity: 1, unitPrice: 111.6 }, to: { quantity: 2, unitPrice: 111.6 } }] },
    { invoice_number: 'INV-4', order_id: 'QB-INV-4', imported_at: DAYS(4), flag_resolved_at: null, flagged_change: null },
  ],
  orders: [
    { id: 'QB-INV-2', qb_invoice_number: 'INV-2', horecas: { name: 'Harbour Bistro' } },
    { id: 'QB-INV-3', qb_invoice_number: 'INV-3', horecas: { name: 'Corner Cafe' } },
    { id: 'QB-INV-5', qb_invoice_number: 'INV-5', horecas: { name: 'Pier Deli' } },
  ],
  products: [
    { id: 334, sku: 'URCP500', name: 'Chilli Powder 500g' },
    { id: 259, sku: 'URCP200', name: 'Chilli Powder 200g' },
    { id: 330, sku: 'MC450', name: 'Mango Chutney 450g' },
  ],
  locations: [{ id: 501, code: 'B-1-10-L2' }],
  audit_events: [] as Row[],
})

const ACTOR = { userId: 'u1', role: 'Manager' as const }

describe('toOfficeDifferences', () => {
  it('describes a short pick, an unrecorded pick and an invoice change, and splits To do from Done', () => {
    const payload: OfficeDifferencesPayload = {
      picks: [
        { id: 1, orderId: 'QB-INV-2', invoiceNumber: 'INV-2', customer: 'Harbour Bistro', productSku: 'URCP500', productName: 'Chilli Powder 500g', kind: 'short', orderedQty: 3, pickedQty: 1, unrecordedQtyBase: 0, recountNeeded: false, binCode: null, note: null, createdAt: DAYS(1), resolvedAt: null },
        { id: 2, orderId: 'QB-INV-5', invoiceNumber: 'INV-5', customer: 'Pier Deli', productSku: 'URCP200', productName: 'Chilli Powder 200g', kind: 'unrecorded_stock', orderedQty: 2, pickedQty: 2, unrecordedQtyBase: 6, recountNeeded: true, binCode: 'B-1-10-L2', note: null, createdAt: DAYS(2), resolvedAt: null },
        { id: 3, orderId: 'QB-INV-2', invoiceNumber: 'INV-2', customer: 'Harbour Bistro', productSku: 'URCP200', productName: 'Chilli Powder 200g', kind: 'short', orderedQty: 1, pickedQty: 0, unrecordedQtyBase: 0, recountNeeded: false, binCode: null, note: 'Credit raised', createdAt: DAYS(9), resolvedAt: DAYS(5) },
      ],
      invoices: [
        { invoiceNumber: 'INV-3', orderId: 'QB-INV-3', customer: 'Corner Cafe', importedAt: DAYS(3), resolvedAt: null, changeKey: 'k3',
          differences: [
            { kind: 'altered', productId: 330, qbProductName: 'QB Chutney', productName: 'Mango Chutney 450g', from: { quantity: 1, unitPrice: 111.6 }, to: { quantity: 2, unitPrice: 111.6 } },
            { kind: 'altered', productId: 259, qbProductName: 'QB Chilli', productName: 'Chilli Powder 200g', from: { quantity: 1, unitPrice: 140 }, to: { quantity: 1, unitPrice: 150 } },
            { kind: 'added', productId: 334, qbProductName: 'QB Chilli 500', productName: 'Chilli Powder 500g', quantity: 2, unitPrice: 153 },
            { kind: 'removed', productId: 33, productName: 'Old Line', quantity: 4, unitPrice: 1 },
            { kind: 'customer', fromHorecaId: 1, toHorecaId: 2 },
          ] },
      ],
    }

    const { todo, done } = toOfficeDifferences(payload)

    expect(todo.map((r) => [r.kind, r.reference, r.customer, r.lines])).toEqual([
      ['pick', 'INV-2', 'Harbour Bistro', ['Short: ordered 3, shipped 1']],
      ['pick', 'INV-5', 'Pier Deli', ['Picked more than the system showed at B-1-10-L2']],
      ['invoice', 'INV-3', 'Corner Cafe', [
        'Mango Chutney 450g: 1 → 2',
        'Chilli Powder 200g: price $140.00 → $150.00',
        'Added: Chilli Powder 500g × 2',
        'Removed: Old Line × 4',
        'Customer changed',
      ]],
    ])
    expect(todo[1].recount).toEqual({ bin: 'B-1-10-L2' })
    expect(todo[0].recount).toBeNull()
    expect(done.map((r) => [r.reference, r.note])).toEqual([['INV-2', 'Credit raised']])
  })
})

describe('resolveOfficeDifference', () => {
  it('marks an open pick difference done with who and a note, and refuses one already done', async () => {
    const tables = tablesFixture()
    const { client } = fakeAdmin(tables)

    const seen = { pickedQty: 1, unrecordedQtyBase: 0 }
    await resolveOfficeDifference(client, { kind: 'pick', id: 1, seen, note: 'Credit raised in QB' }, ACTOR, NOW)

    const row = tables.pick_differences[0]
    expect(row.resolved_at).toBe(NOW.toISOString())
    expect(row.resolved_by).toBe('u1')
    expect(row.note).toBe('Credit raised in QB')
    expect(tables.pick_differences[1].resolved_at).toBeNull()
    await expect(resolveOfficeDifference(client, { kind: 'pick', id: 1, seen }, ACTOR, NOW))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(resolveOfficeDifference(client, { kind: 'pick', id: 999, seen }, ACTOR, NOW))
      .rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('marks a flagged invoice done, and refuses one with nothing flagged', async () => {
    const tables = tablesFixture()
    const { client, writes } = fakeAdmin(tables)

    const { invoices } = await listOfficeDifferences(client, NOW)
    const seen = { changeKey: invoices[0].changeKey }
    await resolveOfficeDifference(client, { kind: 'invoice', id: 'INV-3', seen }, ACTOR, NOW)

    expect(tables.qb_invoice_imports[0].flag_resolved_at).toBe(NOW.toISOString())
    expect(tables.qb_invoice_imports[0].flagged_change).not.toBeNull()
    expect(writes.some((w) => w.table === 'audit_events' && w.values.resource === 'qb_invoice_flag')).toBe(true)
    await expect(resolveOfficeDifference(client, { kind: 'invoice', id: 'INV-4', seen }, ACTOR, NOW))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(resolveOfficeDifference(client, { kind: 'invoice', id: 'INV-3', seen }, ACTOR, NOW))
      .rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('refuses an item that changed after the list was loaded', async () => {
    const tables = tablesFixture()
    const { client } = fakeAdmin(tables)
    const { picks, invoices } = await listOfficeDifferences(client, NOW)

    // A further over-pick grows the row; a re-upload replaces the invoice's change.
    tables.pick_differences[1].unrecorded_qty_base = 9
    tables.qb_invoice_imports[0].flagged_change = [{ kind: 'customer', fromHorecaId: 1, toHorecaId: 2 }] as any

    await expect(resolveOfficeDifference(client, { kind: 'pick', id: 2, seen: { pickedQty: picks[1].pickedQty, unrecordedQtyBase: picks[1].unrecordedQtyBase } }, ACTOR, NOW))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/changed/) })
    await expect(resolveOfficeDifference(client, { kind: 'invoice', id: 'INV-3', seen: { changeKey: invoices[0].changeKey } }, ACTOR, NOW))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/changed/) })
    expect(tables.pick_differences[1].resolved_at).toBeNull()
    expect(tables.qb_invoice_imports[0].flag_resolved_at).toBeNull()
  })
})

describe('listOfficeDifferences', () => {
  it('joins order, customer, product and bin, and leaves out rows done over 30 days ago', async () => {
    const { client } = fakeAdmin(tablesFixture())

    const out = await listOfficeDifferences(client, NOW)

    expect(out.picks.map((p) => p.id)).toEqual([1, 2])
    expect(out.picks[1]).toMatchObject({
      orderId: 'QB-INV-5', invoiceNumber: 'INV-5', customer: 'Pier Deli',
      productSku: 'URCP200', productName: 'Chilli Powder 200g', kind: 'unrecorded_stock',
      recountNeeded: true, binCode: 'B-1-10-L2', unrecordedQtyBase: 6, resolvedAt: null,
    })
    expect(out.invoices).toHaveLength(1)
    expect(out.invoices[0]).toMatchObject({ invoiceNumber: 'INV-3', orderId: 'QB-INV-3', customer: 'Corner Cafe', resolvedAt: null })
    expect(out.invoices[0].differences[0]).toMatchObject({ kind: 'altered', productName: 'Mango Chutney 450g' })
  })
})

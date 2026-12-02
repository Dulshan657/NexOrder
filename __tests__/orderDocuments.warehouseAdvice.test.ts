import { describe, expect, it, vi } from 'vitest'

// orderDocuments.ts is a Deno module: its two URL imports are stubbed so the data
// loader can be exercised here. The PDF side is not under test.
vi.mock('https://esm.sh/pdf-lib@1.17.1', () => ({ PDFDocument: {}, StandardFonts: {}, rgb: () => ({}) }))
vi.mock('https://esm.sh/@supabase/supabase-js@2.103.0', () => ({}))

import { loadOrderForDoc } from '../supabase/functions/_shared/orderDocuments'

// NX-0051: the dispatch advice made on dispatch is loaded for one WAREHOUSE, but
// picks are recorded at the BIN they came from. The loader must match picks to the
// warehouse the bin sits in, not to the warehouse row itself.

type Row = Record<string, unknown>

const W1 = 100 // warehouse
const W2 = 200 // a second warehouse
const BIN_A = 101 // bins inside W1
const BIN_B = 102
const BIN_C = 201 // a bin inside W2

const ROOT: Record<number, number> = { [W1]: W1, [BIN_A]: W1, [BIN_B]: W1, [W2]: W2, [BIN_C]: W2 }
const CODE: Record<number, string> = { [BIN_A]: 'W1-A', [BIN_B]: 'W1-B', [BIN_C]: 'W2-C' }

/**
 * A fake service-role client that applies `.eq()` filters for real, so the
 * loader's own query decides which rows it sees.
 */
function fakeAdmin(tables: Record<string, Row[]>, failReads: string[] = []) {
  const rpc = vi.fn(async (name: string, args: any): Promise<any> => {
    if (name === 'inv_root_warehouse') return { data: ROOT[args.p_location_id] ?? null, error: null }
    if (name === 'wie_order_alloc_bins') return { data: [], error: null }
    return { data: null, error: null }
  })
  const from = vi.fn((table: string) => {
    let rows = [...(tables[table] ?? [])]
    const q: any = {
      select: () => q,
      eq: (col: string, val: unknown) => {
        rows = rows.filter((r) => r[col] === val)
        return q
      },
      order: () => q,
      limit: (n: number) => {
        rows = rows.slice(0, n)
        return q
      },
      single: async () => (rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: 'none' } }),
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(
          failReads.includes(table) ? { data: null, error: { message: `${table} read failed` } } : { data: rows, error: null },
        ).then(resolve, reject),
    }
    return q
  })
  return { from, rpc } as any
}

const pick = (order_item_id: number, picked_qty: number, location_id: number): Row => ({
  order_id: 'ORD-1',
  order_item_id,
  picked_qty,
  location_id,
  locations: { code: CODE[location_id] },
  batches: null,
})

function orderWithPicks(picks: Row[], failReads: string[] = []) {
  return fakeAdmin({
    orders: [{ id: 'ORD-1', status: 'dispatched', order_date: '2026-11-30', delivery_date: null, horeca_id: 1, horecas: { name: 'Test Cafe', address: '1 Test St' } }],
    order_items: [
      { id: 1, order_id: 'ORD-1', product_id: 11, product_name: 'Product One', product_sku: 'P1', quantity: 3 },
      { id: 2, order_id: 'ORD-1', product_id: 22, product_name: 'Product Two', product_sku: 'P2', quantity: 1 },
      { id: 3, order_id: 'ORD-1', product_id: 33, product_name: 'Product Three', product_sku: 'P3', quantity: 2 },
    ],
    pick_progress: picks,
    locations: [{ id: W1, kind: 'WAREHOUSE', code: 'W1' }, { id: W2, kind: 'WAREHOUSE', code: 'W2' }],
    app_settings: [{ id: 1, company_name: 'Test Co', company_address: '', company_phone: '', company_email: '', currency: 'AUD', company_logo_url: null }],
  }, failReads)
}

const summary = (lines: Array<{ productSku: string; ordered: number; picked: number }>) =>
  lines.map((l) => `${l.productSku} ${l.ordered}/${l.picked}`)

describe('loadOrderForDoc for one warehouse', () => {
  it('lists lines picked at bins inside the warehouse', async () => {
    // Line 1 picked across two bins of W1; line 2 picked at one bin of W1.
    const admin = orderWithPicks([pick(1, 2, BIN_A), pick(1, 1, BIN_B), pick(2, 1, BIN_A)])

    const data = await loadOrderForDoc(admin, 'ORD-1', W1)

    expect(summary(data.lines)).toEqual(['P1 3/3', 'P2 1/1'])
  })

  it('leaves out picks made in another warehouse', async () => {
    // Line 1 picked in W1; line 3 picked only in W2.
    const admin = orderWithPicks([pick(1, 3, BIN_A), pick(3, 2, BIN_C)])

    const w1 = await loadOrderForDoc(admin, 'ORD-1', W1)
    const w2 = await loadOrderForDoc(admin, 'ORD-1', W2)

    expect(summary(w1.lines)).toEqual(['P1 3/3'])
    expect(summary(w2.lines)).toEqual(['P3 2/2'])
  })

  it('counts a pick recorded at the warehouse row itself', async () => {
    // A pick with no bin given is recorded at the warehouse (record-pick defaults it).
    const admin = orderWithPicks([pick(1, 2, W1), pick(1, 1, BIN_A)])

    const data = await loadOrderForDoc(admin, 'ORD-1', W1)

    expect(summary(data.lines)).toEqual(['P1 3/3'])
  })

  it('resolves each location once, and leaves out one that has no warehouse', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ORPHAN = 999
    const admin = orderWithPicks([pick(1, 1, BIN_A), pick(1, 2, BIN_A), pick(2, 1, ORPHAN)])

    const data = await loadOrderForDoc(admin, 'ORD-1', W1)

    expect(summary(data.lines)).toEqual(['P1 3/3'])
    const resolved = admin.rpc.mock.calls.filter(([name]: [string]) => name === 'inv_root_warehouse')
    expect(resolved.map(([, args]: [string, any]) => args.p_location_id).sort()).toEqual([BIN_A, ORPHAN])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${ORPHAN}`))
    warn.mockRestore()
  })

  it('fails rather than shows nothing shipped when the picks cannot be read', async () => {
    const admin = orderWithPicks([pick(1, 3, BIN_A)], ['pick_progress'])

    await expect(loadOrderForDoc(admin, 'ORD-1', W1)).rejects.toThrow('pick_progress read failed')
  })
})

describe('loadOrderForDoc for the whole order', () => {
  it('lists every line with what was picked anywhere (unchanged by NX-0051)', async () => {
    const admin = orderWithPicks([pick(1, 2, BIN_A), pick(1, 1, BIN_C), pick(2, 1, BIN_B)])

    const data = await loadOrderForDoc(admin, 'ORD-1')

    expect(summary(data.lines)).toEqual(['P1 3/3', 'P2 1/1', 'P3 2/0'])
  })
})

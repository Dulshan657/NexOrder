/**
 * NX-0059 — "Give it a home" offers rack levels, and a same-brand shared home
 * (mig 00153), against the live dev database.
 *
 *   wie_home_bin_candidate_facts   reads rack levels (kind SHELF) as well as
 *                                  bins, never the RACK itself, and returns
 *                                  the product's brand and the other homes'
 *   wie_complete_putaway_many_tx   with p_make_home, saves the home before the
 *                                  rules run: a same-brand home can be shared,
 *                                  another brand's is refused, nothing written
 *
 * Made-up data only (TST-SHARE-* products in a made-up warehouse). Every test
 * runs inside BEGIN … ROLLBACK, so nothing survives. When dev does not have
 * 00153 yet, the test applies it inside that same transaction (minus its own
 * BEGIN/COMMIT), so it is rolled back too and dev is left as it was.
 *
 * Run with: `npm run test:integration -- homeChoicesRackLevels` (dev credentials).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import type pg from 'pg'
import { hasDbCreds, withRollbackTx, expectRaise } from './support/pgTestClient'
import {
  homeBinCandidateFactsFromRow,
  homeBinChoices,
  type HomeBinCandidateFactsRow,
} from '../supabase/functions/_shared/wie/homeBinHealth'

const MIGRATION = resolve(__dirname, '..', 'supabase', 'migrations', '00153_home_candidates_rack_levels.sql')

let seq = 0
const uniq = (): string => `${Date.now()}-${++seq}`

/** Apply 00153 inside the open transaction unless dev already has it. */
async function ensureMigration(client: pg.Client): Promise<void> {
  const r = await client.query(
    `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'wie_home_bin_candidate_facts'
        AND 'other_home_brands' = ANY (p.proargnames)`)
  if (r.rowCount) return
  const sql = readFileSync(MIGRATION, 'utf8')
    .replace(/^BEGIN;\s*$/m, '')
    .replace(/^COMMIT;\s*$/m, '')
  await client.query(sql)
}

interface World {
  warehouseId: number
  rack: number
  /** An empty pick level on the rack. */
  shelf: number
  /** A pick level home to product A (brand "Brand A"), which holds stock. */
  shared: number
  /** A plain floor bin. */
  bin: number
  a: { id: number; sku: string }
  /** Same brand as A, no home. */
  b: { id: number; sku: string }
  /** Another brand, no home. */
  c: { id: number; sku: string }
  /** Blank brand, no home. */
  d: { id: number; sku: string }
}

async function newProduct(client: pg.Client, token: string, suffix: string, brand: string | null) {
  const supplier = await client.query<{ id: number }>(
    `INSERT INTO public.suppliers (id, name, contact_person, email, phone)
     VALUES ((SELECT COALESCE(MAX(id),0)+1 FROM public.suppliers), $1, '', $2, '') RETURNING id`,
    [`TST-SHARE Supplier ${token}${suffix}`, `tst-share-${token}${suffix}@test.local`])
  const sku = `TST-SHARE-${token}${suffix}`
  const p = await client.query<{ id: number }>(
    `INSERT INTO public.products (id, sku, name, price, category, unit, carton_size, supplier_id, inventory, size_factor, brand)
     VALUES ((SELECT COALESCE(MAX(id),0)+1 FROM public.products), $1, $2, 5, 'Other', 'EA', 12, $3, 0, 1, $4)
     RETURNING id`,
    [sku, `TST-SHARE Product ${token}${suffix}`, supplier.rows[0].id, brand])
  return { id: p.rows[0].id, sku }
}

async function seed(client: pg.Client): Promise<World> {
  const token = uniq()
  const path = `TSTSHAREWH${token}`
  const wh = await client.query<{ id: number }>(
    `INSERT INTO public.locations (parent_id, kind, code, name, materialized_path, is_active, location_type)
     VALUES (NULL, 'WAREHOUSE', $1, $1, $2, true, 'racked') RETURNING id`,
    [`TST-SHARE-WH-${token}`, path])
  const warehouseId = wh.rows[0].id
  const layout = await client.query<{ id: number }>(
    `INSERT INTO public.warehouse_layouts (warehouse_id, name, status, cell_size_m)
     VALUES ($1, 'Test', 'published', 2) RETURNING id`, [warehouseId])
  const layoutId = layout.rows[0].id
  await client.query('UPDATE public.locations SET active_layout_id=$1 WHERE id=$2', [layoutId, warehouseId])

  const place = async (id: number, x: number) => client.query(
    `INSERT INTO public.layout_placements (layout_id, location_id, floor, x, y, w, h, rotation, graph_node_id, access_offset_m)
     VALUES ($1, $2, 0, $3, 0, 1, 1, 0, NULL, 0)`, [layoutId, id, x])

  const rackCode = `TST-SHARE-R-${token}`
  const rackPath = `${path}/${rackCode}`
  const rack = (await client.query<{ id: number }>(
    `INSERT INTO public.locations (parent_id, kind, code, name, materialized_path, is_active)
     VALUES ($1, 'RACK', $2, $2, $3, true) RETURNING id`, [warehouseId, rackCode, rackPath])).rows[0].id
  const level = async (n: number) => {
    const code = `${rackCode}-L${n}`
    const id = (await client.query<{ id: number }>(
      `INSERT INTO public.locations (parent_id, kind, code, name, materialized_path, is_active, level_role)
       VALUES ($1, 'SHELF', $2, $2, $3, true, 'pick') RETURNING id`,
      [rack, code, `${rackPath}/${code}`])).rows[0].id
    await place(id, n)
    return id
  }
  const shelf = await level(1)
  const shared = await level(2)
  const binCode = `TST-SHARE-B-${token}`
  const bin = (await client.query<{ id: number }>(
    `INSERT INTO public.locations (parent_id, kind, code, name, materialized_path, is_active, capacity_slots)
     VALUES ($1, 'BIN', $2, $2, $3, true, 100) RETURNING id`,
    [warehouseId, binCode, `${path}/${binCode}`])).rows[0].id
  await place(bin, 9)

  const a = await newProduct(client, token, '-A', 'Brand A')
  const b = await newProduct(client, token, '-B', ' brand a ')
  const c = await newProduct(client, token, '-C', 'Brand C')
  const d = await newProduct(client, token, '-D', null)
  await client.query(
    `INSERT INTO public.product_home_bins (product_id, warehouse_id, bin_id, purpose) VALUES ($1, $2, $3, 'primary')`,
    [a.id, warehouseId, shared])
  await leg(client, a.id, shared, 6)
  for (const p of [b, c, d]) await leg(client, p.id, warehouseId, 20)
  return { warehouseId, rack, shelf, shared, bin, a, b, c, d }
}

async function leg(client: pg.Client, productId: number, locationId: number, qty: number): Promise<void> {
  await client.query(
    `SELECT public.inv_apply_leg($1, $2, NULL, $3, 0, 'receipt', NULL, 'test', NULL, NULL)`,
    [productId, locationId, qty])
}

async function line(client: pg.Client, w: World, productId: number, qty: number, bin: number): Promise<number> {
  const layout = await client.query<{ id: number }>(
    'SELECT active_layout_id AS id FROM public.locations WHERE id = $1', [w.warehouseId])
  const r = await client.query<{ id: string }>(
    `INSERT INTO public.wie_putaway_recommendations
       (warehouse_id, layout_id, product_id, quantity, recommended_location_id,
        explanation, engine_version, status, suggestion_source)
     VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, 'test', 'suggested', 'engine') RETURNING id`,
    [w.warehouseId, layout.rows[0].id, productId, qty, bin])
  return Number(r.rows[0].id)
}

async function actor(client: pg.Client): Promise<string> {
  const r = await client.query<{ id: string }>('SELECT id FROM public.profiles ORDER BY id LIMIT 1')
  return r.rows[0].id
}

async function facts(client: pg.Client, w: World, productId: number, bin: number | null = null) {
  const r = await client.query<HomeBinCandidateFactsRow>(
    'SELECT * FROM public.wie_home_bin_candidate_facts($1, $2, $3)', [w.warehouseId, productId, bin])
  return r.rows.map((row) => homeBinCandidateFactsFromRow(row, w.warehouseId))
}

async function homeOf(client: pg.Client, productId: number): Promise<number | null> {
  const r = await client.query<{ bin_id: number }>(
    `SELECT bin_id FROM public.product_home_bins WHERE product_id = $1 AND purpose = 'primary'`, [productId])
  return r.rows[0]?.bin_id ?? null
}

async function onHand(client: pg.Client, productId: number, locationId: number): Promise<number> {
  const r = await client.query<{ q: string }>(
    'SELECT COALESCE(SUM(on_hand),0) AS q FROM public.inventory_balances WHERE product_id=$1 AND location_id=$2',
    [productId, locationId])
  return Number(r.rows[0].q)
}

const many = 'SELECT public.wie_complete_putaway_many_tx($1::jsonb, $2, $3::uuid, NULL, false, $4) AS out'
const alloc = (id: number, qty: number) => JSON.stringify([{ id, qty }])

describe('NX-0059 home choices on rack levels (live RPCs, rollback-isolated)', () => {
  it('has database credentials', () => {
    expect(hasDbCreds()).toBe(true)
  })

  it('reads rack levels and bins, never the rack, with the brands of the other homes', async () => {
    await withRollbackTx(async (client) => {
      await ensureMigration(client)
      const w = await seed(client)
      const rows = await facts(client, w, w.b.id)
      const ids = rows.map((f) => f.binId).sort((x, y) => x - y)
      expect(ids).toEqual([w.shelf, w.shared, w.bin].sort((x, y) => x - y))
      expect(ids).not.toContain(w.rack)

      const shelf = rows.find((f) => f.binId === w.shelf)!
      expect(shelf.isActive).toBe(true)
      expect(shelf.levelRole).toBe('pick')
      expect(shelf.inActiveLayout).toBe(true)
      expect(shelf.otherHomeSkus).toEqual([])
      expect(shelf.brand).toBe(' brand a ')

      const shared = rows.find((f) => f.binId === w.shared)!
      expect(shared.otherHomeSkus).toEqual([w.a.sku])
      expect(shared.otherHomeBrands).toEqual(['Brand A'])

      // p_bin_id narrows to that one shelf.
      const one = await facts(client, w, w.b.id, w.shelf)
      expect(one.map((f) => f.binId)).toEqual([w.shelf])
    })
  })

  it('the chooser keeps a same-brand shared level and leaves it out for another brand', async () => {
    await withRollbackTx(async (client) => {
      await ensureMigration(client)
      const w = await seed(client)
      // Only the home-sharing rule is under test: the made-up layout has no dock
      // route, which every choice would otherwise fail on.
      const judge = async (productId: number) =>
        homeBinChoices((await facts(client, w, productId)).map((f) => ({ ...f, hasDockRoute: true })))
          .map((c) => c.binId)
      expect(await judge(w.b.id)).toContain(w.shared)
      expect(await judge(w.b.id)).toContain(w.shelf)
      expect(await judge(w.c.id)).not.toContain(w.shared)
      expect(await judge(w.d.id)).not.toContain(w.shared)
    })
  })

  it('make_home onto a same-brand home puts the stock away there and homes the product there', async () => {
    await withRollbackTx(async (client) => {
      await ensureMigration(client)
      const w = await seed(client)
      const id = await line(client, w, w.b.id, 5, w.shared)
      const r = await client.query(many, [alloc(id, 5), w.shared, await actor(client), true])
      expect(r.rows[0].out.home_set).toBe(true)
      expect(await homeOf(client, w.b.id)).toBe(w.shared)
      expect(await onHand(client, w.b.id, w.shared)).toBe(5)
      expect(await onHand(client, w.a.id, w.shared)).toBe(6)
    })
  })

  it('make_home onto an empty rack level homes the product there', async () => {
    await withRollbackTx(async (client) => {
      await ensureMigration(client)
      const w = await seed(client)
      const id = await line(client, w, w.c.id, 5, w.shelf)
      const r = await client.query(many, [alloc(id, 5), w.shelf, await actor(client), true])
      expect(r.rows[0].out.home_set).toBe(true)
      expect(await homeOf(client, w.c.id)).toBe(w.shelf)
    })
  })

  it('make_home onto another or a blank brand\'s home is refused and writes nothing', async () => {
    await withRollbackTx(async (client) => {
      await ensureMigration(client)
      const w = await seed(client)
      const who = await actor(client)
      const code = (await client.query<{ code: string }>('SELECT code FROM public.locations WHERE id=$1', [w.shared])).rows[0].code
      const words = new RegExp(`CONFLICT: ${code} is the home location of ${w.a.sku}; choose another location\\.`)
      for (const p of [w.c, w.d]) {
        const id = await line(client, w, p.id, 5, w.shared)
        await expectRaise(client, many, [alloc(id, 5), w.shared, who, true], words)
        expect(await homeOf(client, p.id)).toBeNull()
        expect(await onHand(client, p.id, w.shared)).toBe(0)
      }
    })
  })

  it('without make_home a product with no home is still refused at another product\'s home', async () => {
    await withRollbackTx(async (client) => {
      await ensureMigration(client)
      const w = await seed(client)
      const id = await line(client, w, w.b.id, 5, w.shared)
      await expectRaise(client, many, [alloc(id, 5), w.shared, await actor(client), false],
        /CONFLICT: .* is the home location of /)
      expect(await homeOf(client, w.b.id)).toBeNull()
    })
  })
})

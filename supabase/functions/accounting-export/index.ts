// accounting-export Edge Function (NX-0040)
//
// The bookkeeper's file. Dispatched and delivered orders wait in a queue; an
// Admin or Manager picks some and downloads one CSV, one row per shipped line,
// for a Xero/MYOB sales-invoice import. The orders are then held in a numbered
// batch so they cannot be billed twice. An Admin may release a batch (reason
// required) to put its orders back in the queue, e.g. when the import failed.
//
//   list          the queue, plus recent batches and which of their orders
//                 changed after export                        Admin, Manager
//   create_batch  build the CSV, claim the orders, store it    Admin, Manager
//   download      the stored CSV, byte-identical every time    Admin, Manager
//   release       return a batch's orders to the queue         Admin only
//
// THE FILE IS BUILT FROM _shared/accountingExport, which the screen imports
// too: rows, quantities, money, dates and the formula guard are decided once.
//
// THE CLAIM IS THE AUTHORITY. This function checks eligibility before building
// the file so it can say which order is the problem, but acct_export_claim
// (mig 00148) re-checks under row locks and a unique index, and its verdict wins.
//
// The tables are service-role only (00148); nothing else reads or writes them.

// deno-lint-ignore-file no-explicit-any
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts'
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.103.0'
import { z } from 'https://esm.sh/zod@3.23.8'
import { requireAuth, type UserRole } from '../_shared/auth.ts'
import { EdgeFunctionError, errorResponse, isEdgeFunctionError } from '../_shared/errors.ts'
import { logAuditEvent } from '../_shared/audit.ts'
import { corsHeadersFor } from '../_shared/cors.ts'
import { checkRateLimit } from '../_shared/rateLimit.ts'
import { requireModule } from '../_shared/modules.ts'
import {
  assembleExportOrders,
  type ItemRow,
  type OrderRow,
  type PickRow,
} from '../_shared/accountingExport/assemble.ts'
import { buildExportRows } from '../_shared/accountingExport/buildRows.ts'
import { readAllIn } from '../_shared/accountingExport/paging.ts'
import { batchFileName, toAccountingCsv } from '../_shared/accountingExport/csv.ts'
import { exportFingerprint, isExportEligible } from '../_shared/accountingExport/eligibility.ts'
import {
  MAX_ORDERS_PER_BATCH,
  PENDING_LIST_LIMIT,
  RELEASE_REASON_MAX,
  RELEASE_REASON_MIN,
  type ExportOrderInput,
} from '../_shared/accountingExport/types.ts'

const ALLOWED: ReadonlyArray<UserRole> = ['Admin', 'Manager']
const BATCHES_PER_PAGE = 30
/** "Changed since export" is checked for the newest open batches only: it reloads
 *  every order they hold, and a bookkeeper corrects drift soon after export. */
const CHANGE_CHECK_BATCHES = 10

const inputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('list'),
    /** Page the batch history: batches numbered below this. */
    beforeBatchNumber: z.number().int().positive().optional(),
  }),
  z.object({
    action: z.literal('create_batch'),
    orderIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_ORDERS_PER_BATCH),
  }),
  z.object({ action: z.literal('download'), batchId: z.number().int().positive() }),
  z.object({
    action: z.literal('release'),
    batchId: z.number().int().positive(),
    reason: z.string().trim().min(RELEASE_REASON_MIN).max(RELEASE_REASON_MAX),
  }),
])

type Auth = Awaited<ReturnType<typeof requireAuth>>

serve(async (req: Request) => {
  const corsHeaders = corsHeadersFor(req)
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    requireModule('sales_orders')
    const auth = await requireAuth(req, { allowedRoles: ALLOWED })

    await limit(`accounting-export:${auth.userId}`, 60)

    const body = await req.json().catch(() => {
      throw new EdgeFunctionError('INVALID_INPUT', 'Request body must be valid JSON')
    })
    const parsed = inputSchema.safeParse(body)
    if (!parsed.success) {
      throw new EdgeFunctionError('INVALID_INPUT', 'Invalid request body', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      })
    }
    const input = parsed.data

    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { persistSession: false } },
    )

    let result: unknown
    switch (input.action) {
      case 'list':
        result = await listQueue(admin, input.beforeBatchNumber ?? null)
        break
      case 'create_batch':
        // Its own bucket: a burst of cheap list calls must not lock out an export.
        await limit(`accounting-export:write:${auth.userId}`, 10)
        result = await createBatch(admin, auth, input.orderIds)
        break
      case 'download':
        result = await downloadBatch(admin, auth, input.batchId)
        break
      case 'release':
        if (auth.role !== 'Admin') {
          throw new EdgeFunctionError('FORBIDDEN', 'Only an Admin can release an export batch')
        }
        await limit(`accounting-export:write:${auth.userId}`, 10)
        result = await releaseBatch(admin, auth, input.batchId, input.reason)
        break
    }

    return new Response(JSON.stringify({ ok: true, ...(result as object) }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    if (isEdgeFunctionError(e)) return e.toResponse(req)
    console.error('[accounting-export]', e)
    return errorResponse('INTERNAL', e instanceof Error ? e.message : 'Unknown error', undefined, undefined, req)
  }
})

async function limit(key: string, max: number): Promise<void> {
  const rl = await checkRateLimit(key, { windowMs: 60_000, max })
  if (!rl.ok) {
    throw new EdgeFunctionError(
      'TOO_MANY_REQUESTS',
      `Rate limit exceeded; try again in ${Math.ceil(rl.resetMs / 1000)}s`,
    )
  }
}

// ── Loading ─────────────────────────────────────────────────────────────────

/**
 * Every row of `table` whose `column` is in `ids`, paged past the 1000-row cap
 * (review finding H1: an un-paged read dropped order lines without an error).
 * `orderBy` must be a unique key, or rows can repeat or vanish between pages.
 */
async function selectIn<T>(
  admin: SupabaseClient,
  table: string,
  columns: string,
  column: string,
  ids: ReadonlyArray<string>,
  orderBy: ReadonlyArray<string> = ['id'],
): Promise<T[]> {
  try {
    return await readAllIn<T>(ids, (chunk, from, to) => {
      let q = admin.from(table).select(columns).in(column, chunk)
      for (const key of orderBy) q = q.order(key, { ascending: true })
      return q.range(from, to) as any
    })
  } catch (e) {
    throw new EdgeFunctionError('INTERNAL', `Failed to read ${table}: ${e instanceof Error ? e.message : e}`)
  }
}

/** How many order_items the database holds for these orders, counted server-side. */
async function countOrderItems(admin: SupabaseClient, ids: ReadonlyArray<string>): Promise<number> {
  let total = 0
  for (let i = 0; i < ids.length; i += 100) {
    const { count, error } = await admin
      .from('order_items')
      .select('id', { count: 'exact', head: true })
      .in('order_id', ids.slice(i, i + 100))
    if (error) throw new EdgeFunctionError('INTERNAL', `Failed to count order lines: ${error.message}`)
    total += count ?? 0
  }
  return total
}

/** The orders, in the order of `ids`, ready for the shared module. */
async function loadExportOrders(
  admin: SupabaseClient,
  ids: ReadonlyArray<string>,
  opts: { verifyComplete?: boolean } = {},
): Promise<ExportOrderInput[]> {
  if (ids.length === 0) return []
  const [orders, items, picks, shorts] = await Promise.all([
    selectIn<OrderRow>(
      admin,
      'orders',
      'id, status, order_date, status_history, qb_invoice_number, horecas(name, abn, billing_email)',
      'id',
      ids,
    ),
    selectIn<ItemRow>(
      admin,
      'order_items',
      'id, order_id, quantity, pack_size, unit_price, product_name, product_sku, product_uoms(code), products(tax_code)',
      'order_id',
      ids,
    ),
    selectIn<PickRow>(admin, 'pick_progress', 'id, order_id, order_item_id, picked_qty', 'order_id', ids),
    selectIn<{ order_id: string }>(admin, 'pick_differences', 'id, order_id', 'order_id', ids),
  ])

  // A file is money: refuse to build one from a read that came back short.
  if (opts.verifyComplete) {
    const expected = await countOrderItems(admin, ids)
    if (expected !== items.length) {
      throw new EdgeFunctionError(
        'INTERNAL',
        `Read ${items.length} of ${expected} order lines; nothing was exported. Try again.`,
      )
    }
  }
  const byId = new Map(orders.map((o) => [o.id, o]))
  const ordered = ids.map((id) => byId.get(id)).filter((o): o is OrderRow => Boolean(o))
  return assembleExportOrders(ordered, items, picks, shorts.map((s) => s.order_id))
}

async function openBatchOrderIds(admin: SupabaseClient, ids: ReadonlyArray<string>): Promise<Set<string>> {
  const rows = await selectIn<{ order_id: string; released_at: string | null }>(
    admin,
    'accounting_export_orders',
    'batch_id, order_id, released_at',
    'order_id',
    ids,
    ['batch_id', 'order_id'],
  )
  return new Set(rows.filter((r) => r.released_at === null).map((r) => r.order_id))
}

/** The cutover (mig 00149): YYYY-MM-DD, or null for no limit. */
async function readCutover(admin: SupabaseClient): Promise<string | null> {
  const { data, error } = await admin
    .from('app_settings')
    .select('accounting_export_since')
    .eq('id', 1)
    .maybeSingle()
  if (error) throw new EdgeFunctionError('INTERNAL', `Failed to read the cutover date: ${error.message}`)
  return ((data as any)?.accounting_export_since as string | null) ?? null
}

// ── Actions ─────────────────────────────────────────────────────────────────

async function listQueue(admin: SupabaseClient, beforeBatchNumber: number | null) {
  const { data: pendingIds, error: pendingError } = await admin.rpc('acct_export_pending_ids', {
    p_limit: PENDING_LIST_LIMIT,
  })
  if (pendingError) throw new EdgeFunctionError('INTERNAL', `Failed to list the queue: ${pendingError.message}`)
  const ids = ((pendingIds ?? []) as Array<{ order_id: string }>).map((r) => r.order_id)
  const [pendingOrders, since] = await Promise.all([loadExportOrders(admin, ids), readCutover(admin)])

  const pending = pendingOrders
    .filter((o) => isExportEligible(o, { inOpenBatch: false, since }))
    .map((o) => {
      const rows = buildExportRows([o])
      return {
        orderId: o.id,
        status: o.status,
        orderDate: o.orderDate,
        dispatchedAt: o.dispatchedAt,
        customerName: o.customer.name,
        lineCount: rows.length,
        totalCents: rows.reduce((sum, r) => sum + r.lineTotalCents, 0),
        billsOrderedQty: !o.wentThroughPicking,
      }
    })

  let batchQuery = admin
    .from('accounting_export_batches')
    .select(
      'id, batch_number, created_at, order_count, row_count, released_at, release_reason, ' +
        'creator:profiles!accounting_export_batches_created_by_fkey(name), ' +
        'releaser:profiles!accounting_export_batches_released_by_fkey(name)',
    )
    .order('batch_number', { ascending: false })
    .limit(BATCHES_PER_PAGE + 1)
  if (beforeBatchNumber !== null) batchQuery = batchQuery.lt('batch_number', beforeBatchNumber)
  const { data: batchRows, error: batchError } = await batchQuery
  if (batchError) throw new EdgeFunctionError('INTERNAL', `Failed to list batches: ${batchError.message}`)
  const fetched = (batchRows ?? []) as any[]
  const moreBatches = fetched.length > BATCHES_PER_PAGE
  const batches = fetched.slice(0, BATCHES_PER_PAGE)

  // "Changed since export": today's fingerprint against the one stored, for the
  // orders of the newest open batches on this page (review M2: checking every
  // open batch reloads every order ever exported, on every visit).
  const checkedBatchIds = batches
    .filter((b) => b.released_at === null)
    .slice(0, CHANGE_CHECK_BATCHES)
    .map((b) => String(b.id))
  const members = await selectIn<{ batch_id: number; order_id: string; fingerprint: string }>(
    admin,
    'accounting_export_orders',
    'batch_id, order_id, fingerprint',
    'batch_id',
    checkedBatchIds,
    ['batch_id', 'order_id'],
  )
  const checked = new Set(checkedBatchIds.map(Number))
  const current = await loadExportOrders(admin, [...new Set(members.map((m) => m.order_id))])
  const nowPrint = new Map(current.map((o) => [o.id, exportFingerprint(o)]))
  const changedByBatch = new Map<number, string[]>()
  for (const m of members) {
    if (nowPrint.get(m.order_id) !== m.fingerprint) {
      const list = changedByBatch.get(Number(m.batch_id)) ?? []
      list.push(m.order_id)
      changedByBatch.set(Number(m.batch_id), list)
    }
  }

  return {
    pending,
    pendingTruncated: ids.length >= PENDING_LIST_LIMIT,
    since,
    moreBatches,
    batches: batches.map((b) => ({
      id: Number(b.id),
      batchNumber: b.batch_number,
      fileName: batchFileName(b.batch_number),
      createdAt: b.created_at,
      createdByName: b.creator?.name ?? null,
      orderCount: b.order_count,
      rowCount: b.row_count,
      releasedAt: b.released_at,
      releasedByName: b.releaser?.name ?? null,
      releaseReason: b.release_reason,
      changedOrderIds: (changedByBatch.get(Number(b.id)) ?? []).sort(),
      changeChecked: checked.has(Number(b.id)),
    })),
  }
}

async function createBatch(admin: SupabaseClient, auth: Auth, rawIds: ReadonlyArray<string>) {
  const orderIds = [...new Set(rawIds)]
  const orders = await loadExportOrders(admin, orderIds, { verifyComplete: true })
  const found = new Set(orders.map((o) => o.id))
  const missing = orderIds.filter((id) => !found.has(id))
  if (missing.length > 0) {
    throw new EdgeFunctionError('NOT_FOUND', `No order with id ${missing[0]}`, { orderIds: missing })
  }

  const [open, since] = await Promise.all([openBatchOrderIds(admin, orderIds), readCutover(admin)])
  const refused = orders.filter((o) => !isExportEligible(o, { inOpenBatch: open.has(o.id), since }))
  if (refused.length > 0) {
    throw new EdgeFunctionError(
      'CONFLICT',
      `${refused[0].id} can no longer be exported. Reload the queue.`,
      { orderIds: refused.map((o) => o.id) },
    )
  }

  const rows = buildExportRows(orders)
  const csv = toAccountingCsv(rows)

  const { data, error } = await admin.rpc('acct_export_claim', {
    p_orders: orders.map((o) => ({ order_id: o.id, fingerprint: exportFingerprint(o) })),
    p_csv: csv,
    p_row_count: rows.length,
    p_actor: auth.userId,
  })
  if (error) throw new EdgeFunctionError('INTERNAL', `Export failed: ${error.message}`)
  const claim = data as { ok: boolean; code?: string; order_id?: string; batch_id?: number; batch_number?: number }
  if (!claim?.ok) {
    throw new EdgeFunctionError('CONFLICT', claimMessage(claim?.code, claim?.order_id), {
      reason: claim?.code ?? 'CONFLICT',
      orderId: claim?.order_id ?? null,
    })
  }

  const totalCents = rows.reduce((sum, r) => sum + r.lineTotalCents, 0)
  await logAuditEvent(admin, {
    actorId: auth.userId,
    actorRole: auth.role,
    action: 'create',
    resource: 'accounting_export_batch',
    resourceId: String(claim.batch_id),
    after: { batchNumber: claim.batch_number, orderCount: orders.length, rowCount: rows.length, totalCents },
    metadata: { orderIds: orders.map((o) => o.id) },
  })

  return {
    batchId: claim.batch_id,
    batchNumber: claim.batch_number,
    fileName: batchFileName(claim.batch_number!),
    csv,
  }
}

async function downloadBatch(admin: SupabaseClient, auth: Auth, batchId: number) {
  const { data, error } = await admin
    .from('accounting_export_batches')
    .select('id, batch_number, csv')
    .eq('id', batchId)
    .maybeSingle()
  if (error) throw new EdgeFunctionError('INTERNAL', `Failed to read the batch: ${error.message}`)
  if (!data) throw new EdgeFunctionError('NOT_FOUND', `No export batch ${batchId}`)

  await logAuditEvent(admin, {
    actorId: auth.userId,
    actorRole: auth.role,
    action: 'read',
    resource: 'accounting_export_batch',
    resourceId: String(batchId),
    metadata: { batchNumber: (data as any).batch_number },
  })

  return {
    batchId,
    batchNumber: (data as any).batch_number,
    fileName: batchFileName((data as any).batch_number),
    csv: (data as any).csv,
  }
}

async function releaseBatch(admin: SupabaseClient, auth: Auth, batchId: number, reason: string) {
  const { data, error } = await admin.rpc('acct_export_release', {
    p_batch_id: batchId,
    p_actor: auth.userId,
    p_reason: reason,
  })
  if (error) throw new EdgeFunctionError('INTERNAL', `Release failed: ${error.message}`)
  const res = data as { ok: boolean; code?: string; batch_number?: number; order_ids?: string[] }
  if (!res?.ok) {
    const code = res?.code === 'NOT_FOUND' ? 'NOT_FOUND' : res?.code === 'REASON_REQUIRED' ? 'INVALID_INPUT' : 'CONFLICT'
    throw new EdgeFunctionError(code, releaseMessage(res?.code), { reason: res?.code })
  }

  await logAuditEvent(admin, {
    actorId: auth.userId,
    actorRole: auth.role,
    action: 'update',
    resource: 'accounting_export_batch',
    resourceId: String(batchId),
    before: { released: false },
    after: { released: true },
    reason,
    metadata: { batchNumber: res.batch_number, orderIds: res.order_ids ?? [] },
  })

  return { batchId, batchNumber: res.batch_number, orderIds: res.order_ids ?? [] }
}

function claimMessage(code: string | undefined, orderId: string | undefined): string {
  const which = orderId ? `Order ${orderId}` : 'An order'
  switch (code) {
    case 'ALREADY_EXPORTED':
      return `${which} was exported by someone else a moment ago. Reload the queue.`
    case 'NOT_DISPATCHED':
      return `${which} is not dispatched any more. Reload the queue.`
    case 'QB_IMPORTED':
      return `${which} came from QuickBooks, so it is already in the accounting system.`
    case 'BEFORE_CUTOVER':
      return `${which} was dispatched before the cutover date, so it is not exported.`
    case 'NOTHING_TO_BILL':
      return `${which} has nothing to bill: no line was picked.`
    case 'NOT_FOUND':
      return `${which} no longer exists.`
    default:
      return 'The orders changed while you were exporting them. Reload and try again.'
  }
}

function releaseMessage(code: string | undefined): string {
  switch (code) {
    case 'ALREADY_RELEASED':
      return 'This batch was already released. Reload to see it.'
    case 'NOT_FOUND':
      return 'This batch no longer exists.'
    case 'REASON_REQUIRED':
      return 'Say why the batch is being released.'
    default:
      return 'The batch changed while you were releasing it. Reload and try again.'
  }
}

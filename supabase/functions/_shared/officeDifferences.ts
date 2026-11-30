// NX-0053: the office's list of pick differences and changed invoices.
//
// Both tables are service-role only (00139, 00140); these helpers are what the
// list-office-differences and resolve-office-difference functions run. They are
// written against the client so they can be tested with a fake one.
//
// Resolving changes nothing about stock or the order. It records that the office
// dealt with it (amended QuickBooks, or recounted the bin):
//   pick     pick_differences.resolved_at / resolved_by / note
//   invoice  qb_invoice_imports.flag_resolved_at. The import already keeps a
//            resolved flag resolved when the same change is uploaded again, and
//            reopens it on a new change (qbImport/runImport.ts commitFlag).

// deno-lint-ignore-file no-explicit-any
import { EdgeFunctionError } from './errors.ts'
import { logAuditEvent } from './audit.ts'

export type PickDifferenceKind = 'short' | 'unrecorded_stock'

export interface PickDifferenceItem {
  id: number
  orderId: string
  invoiceNumber: string | null
  customer: string
  productSku: string
  productName: string
  kind: PickDifferenceKind
  /** In the order's own units (cartons for an imported line). */
  orderedQty: number
  pickedQty: number
  /** Base units (packets) picked beyond what the system showed. */
  unrecordedQtyBase: number
  recountNeeded: boolean
  binCode: string | null
  note: string | null
  createdAt: string
  resolvedAt: string | null
}

interface PriceQty {
  quantity: number
  unitPrice: number
}

/** A stored invoice difference (qbImport/classifyInvoices.ts), with the product's name added. */
export type InvoiceChange =
  | { kind: 'added'; productId: number; qbProductName: string; productName?: string; quantity: number; unitPrice: number }
  | { kind: 'removed'; productId: number; productName?: string; quantity: number; unitPrice: number }
  | {
      kind: 'altered'
      productId: number
      qbProductName: string
      productName?: string
      from: PriceQty
      to: PriceQty
      packSize?: { from: number | null; to: number | null }
    }
  | { kind: 'customer'; fromHorecaId: number; toHorecaId: number }

export interface InvoiceFlagItem {
  invoiceNumber: string
  orderId: string
  customer: string
  differences: InvoiceChange[]
  /** Fingerprint of the stored change, sent back on resolve so a newer change is not marked done unseen. */
  changeKey: string
  importedAt: string
  resolvedAt: string | null
}

export interface OfficeDifferencesPayload {
  picks: PickDifferenceItem[]
  invoices: InvoiceFlagItem[]
}

/**
 * What the office resolves, with what it was shown. A pick row can grow (a further
 * over-pick adds to it and reopens it) and an invoice flag can be replaced by a newer
 * change, so the resolve only lands when the row still matches what was on screen.
 * An invoice takes no note: qb_invoice_imports has no column for one.
 */
export type ResolveInput =
  | { kind: 'pick'; id: number; seen: { pickedQty: number; unrecordedQtyBase: number }; note?: string }
  | { kind: 'invoice'; id: string; seen: { changeKey: string } }

/** Done items stay on the list this long, so the office can see what was dealt with. */
export const DONE_KEPT_DAYS = 30

const ALREADY_DONE = 'That item is already done, or no longer exists.'
const CHANGED = 'That item changed since the list was loaded. Reload and check it again.'

/** JSON with object keys sorted, so the same change always gives the same key. */
export function changeKeyOf(value: unknown): string {
  const norm = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(norm)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, norm((v as any)[k])]))
        : v
  return JSON.stringify(norm(value ?? null))
}

function check<T>(res: { data: T | null; error: any }, what: string): T {
  if (res.error) {
    console.error(`[officeDifferences] ${what} failed`, res.error)
    throw new EdgeFunctionError('INTERNAL', 'Could not load the differences, try again.')
  }
  return (res.data ?? []) as T
}

const uniq = <T>(xs: T[]): T[] => [...new Set(xs)]

export async function listOfficeDifferences(admin: any, now: Date = new Date()): Promise<OfficeDifferencesPayload> {
  const since = new Date(now.getTime() - DONE_KEPT_DAYS * 86_400_000).toISOString()

  const [diffRes, flagRes] = await Promise.all([
    admin.from('pick_differences')
      .select('id, order_id, product_id, location_id, kind, ordered_qty, picked_qty, unrecorded_qty_base, recount_needed, note, resolved_at, created_at')
      .or(`resolved_at.is.null,resolved_at.gte.${since}`)
      .order('created_at', { ascending: false }),
    admin.from('qb_invoice_imports')
      .select('invoice_number, order_id, flagged_change, flag_resolved_at, imported_at')
      .not('flagged_change', 'is', null)
      .or(`flag_resolved_at.is.null,flag_resolved_at.gte.${since}`)
      .order('imported_at', { ascending: false }),
  ])
  const diffs = check<any[]>(diffRes, 'pick_differences read')
  const flags = check<any[]>(flagRes, 'qb_invoice_imports read')

  const changes = (f: any): any[] => (Array.isArray(f.flagged_change) ? f.flagged_change : [])
  const orderIds = uniq([...diffs.map((d) => d.order_id), ...flags.map((f) => f.order_id)])
  const productIds = uniq([
    ...diffs.map((d) => Number(d.product_id)),
    ...flags.flatMap((f) => changes(f).filter((c) => c.productId != null).map((c) => Number(c.productId))),
  ])
  const locationIds = uniq(diffs.filter((d) => d.location_id != null).map((d) => Number(d.location_id)))

  const empty = Promise.resolve({ data: [], error: null })
  const [ordersRes, productsRes, locationsRes] = await Promise.all([
    orderIds.length ? admin.from('orders').select('id, qb_invoice_number, horecas(name)').in('id', orderIds) : empty,
    productIds.length ? admin.from('products').select('id, sku, name').in('id', productIds) : empty,
    locationIds.length ? admin.from('locations').select('id, code').in('id', locationIds) : empty,
  ])
  const orders = new Map(check<any[]>(ordersRes, 'orders read').map((o) => [o.id, o]))
  const products = new Map(check<any[]>(productsRes, 'products read').map((p) => [Number(p.id), p]))
  const locations = new Map(check<any[]>(locationsRes, 'locations read').map((l) => [Number(l.id), l]))

  const customerOf = (orderId: string): string => orders.get(orderId)?.horecas?.name ?? '—'

  const picks: PickDifferenceItem[] = diffs.map((d) => {
    const product = products.get(Number(d.product_id))
    return {
      id: Number(d.id),
      orderId: d.order_id,
      invoiceNumber: orders.get(d.order_id)?.qb_invoice_number ?? null,
      customer: customerOf(d.order_id),
      productSku: product?.sku ?? `#${d.product_id}`,
      productName: product?.name ?? 'Unknown product',
      kind: d.kind,
      orderedQty: Number(d.ordered_qty),
      pickedQty: Number(d.picked_qty),
      unrecordedQtyBase: Number(d.unrecorded_qty_base ?? 0),
      recountNeeded: d.recount_needed === true,
      binCode: d.location_id == null ? null : locations.get(Number(d.location_id))?.code ?? null,
      note: d.note ?? null,
      createdAt: d.created_at,
      resolvedAt: d.resolved_at ?? null,
    }
  })

  const invoices: InvoiceFlagItem[] = flags.map((f) => ({
    invoiceNumber: f.invoice_number,
    orderId: f.order_id,
    customer: customerOf(f.order_id),
    differences: changes(f).map((c) =>
      c.productId != null && products.get(Number(c.productId))
        ? { ...c, productName: products.get(Number(c.productId)).name }
        : c,
    ),
    changeKey: changeKeyOf(f.flagged_change),
    importedAt: f.imported_at,
    resolvedAt: f.flag_resolved_at ?? null,
  }))

  return { picks, invoices }
}

function failResolve(error: unknown): never {
  console.error('[officeDifferences] resolve failed', error)
  throw new EdgeFunctionError('INTERNAL', 'Could not mark it done, try again.')
}

export async function resolveOfficeDifference(
  admin: any,
  input: ResolveInput,
  actor: { userId: string; role: string },
  now: Date = new Date(),
): Promise<void> {
  const at = now.toISOString()
  const note = input.kind === 'pick' ? input.note?.trim() || undefined : undefined

  if (input.kind === 'pick') {
    const res = await admin.from('pick_differences')
      .update({ resolved_at: at, resolved_by: actor.userId, ...(note ? { note } : {}) })
      .eq('id', input.id)
      .is('resolved_at', null)
      .eq('picked_qty', input.seen.pickedQty)
      .eq('unrecorded_qty_base', input.seen.unrecordedQtyBase)
      .select('id')
    if (res.error) failResolve(res.error)
    if (!res.data || res.data.length === 0) {
      const open = await admin.from('pick_differences').select('id').eq('id', input.id).is('resolved_at', null)
      throw new EdgeFunctionError('CONFLICT', open.data?.length ? CHANGED : ALREADY_DONE)
    }
  } else {
    const cur = await admin.from('qb_invoice_imports')
      .select('invoice_number, flagged_change')
      .eq('invoice_number', input.id)
      .not('flagged_change', 'is', null)
      .is('flag_resolved_at', null)
    if (cur.error) failResolve(cur.error)
    const row = (cur.data ?? [])[0]
    if (!row) throw new EdgeFunctionError('CONFLICT', ALREADY_DONE)
    const key = changeKeyOf(row.flagged_change)
    if (key !== input.seen.changeKey) throw new EdgeFunctionError('CONFLICT', CHANGED)
    // Matched on the change itself too, so a change written between the read and
    // this update is not marked done.
    const res = await admin.from('qb_invoice_imports')
      .update({ flag_resolved_at: at })
      .eq('invoice_number', input.id)
      // jsonb equality: PostgREST compares the column with this JSON text cast to jsonb.
      .eq('flagged_change', JSON.stringify(row.flagged_change))
      .is('flag_resolved_at', null)
      .select('invoice_number')
    if (res.error) failResolve(res.error)
    if (!res.data || res.data.length === 0) throw new EdgeFunctionError('CONFLICT', CHANGED)
  }

  await logAuditEvent(admin, {
    actorId: actor.userId,
    actorRole: actor.role,
    action: 'update',
    resource: input.kind === 'pick' ? 'pick_difference' : 'qb_invoice_flag',
    resourceId: String(input.id),
    before: { resolved: false },
    after: { resolved: true, ...(note ? { note } : {}) },
  })
}

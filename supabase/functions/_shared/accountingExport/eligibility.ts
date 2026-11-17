// Which orders may be exported, and whether one changed after it was (NX-0040). PURE.
//
// The Edge Function decides with these and the screen previews with them. The
// claim transaction (acct_export_claim) re-asserts the same rules under a row
// lock, because a read here can be stale by the time the batch is written.

import { billedQuantity } from './buildRows.ts'
import { sydneyDay } from './csv.ts'
import { toCents } from './money.ts'
import type { ExportOrderInput } from './types.ts'

/** Statuses at which an order has left the building. */
export const EXPORTABLE_STATUSES: ReadonlyArray<string> = ['dispatched', 'delivered']

export interface EligibilityContext {
  /** The order is already in a batch nobody has released. */
  inOpenBatch: boolean
  /** The cutover (app_settings.accounting_export_since), YYYY-MM-DD. Orders
   *  dispatched before it were invoiced some other way and are never offered.
   *  Null or absent: no limit. */
  since?: string | null
}

/** The day an order counts as dispatched, in Sydney: its recorded dispatch, else
 *  the day it was ordered. Mirrors acct_export_dispatch_day (mig 00149). */
export function exportDay(order: ExportOrderInput): string | null {
  return sydneyDay(order.dispatchedAt) ?? sydneyDay(order.orderDate)
}

export function isExportEligible(order: ExportOrderInput, ctx: EligibilityContext): boolean {
  if (ctx.inOpenBatch) return false
  if (!EXPORTABLE_STATUSES.includes(order.status)) return false
  // Imported FROM QuickBooks (NX-0026/0029): it is already in the accounting
  // system, and exporting it would bill the customer a second time.
  if (order.qbInvoiceNumber !== null && order.qbInvoiceNumber !== '') return false
  if (ctx.since) {
    const day = exportDay(order)
    if (day === null || day < ctx.since) return false
  }
  return order.lines.some((line) => billedQuantity(order, line) > 0)
}

/**
 * A short, stable signature of what an exported order BILLS: each line's billed
 * quantity, unit price in cents and tax code, plus whether it is cancelled.
 *
 * Stored per order when a batch is created. If the current value differs, the
 * screen says "changed since export" and the bookkeeper corrects it by hand.
 * Deliberately blind to anything that would not change an invoice: the customer's
 * name, dispatched → delivered, how a price is spelled, the order of lines.
 */
export function exportFingerprint(order: ExportOrderInput): string {
  const lines = [...order.lines]
    .sort((a, b) => a.orderItemId - b.orderItemId)
    .map((l) => `${l.orderItemId}:${billedQuantity(order, l)}:${toCents(l.unitPrice)}:${l.taxCode}`)
  const canonical = `${order.status === 'cancelled' ? 'X' : 'O'}|${lines.join(';')}`
  return fnv1a(canonical)
}

/** FNV-1a, 32-bit, as 8 hex digits. Not cryptographic; it detects change. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

interface HistoryEntry {
  status?: string
  timestamp?: string
}

/** When the order left: the first `dispatched` entry, else the first `delivered`. */
export function dispatchedAtFromHistory(history: unknown): string | null {
  if (!Array.isArray(history)) return null
  const entries = history as HistoryEntry[]
  const first = (status: string) =>
    entries.find((e) => e && e.status === status && typeof e.timestamp === 'string')?.timestamp
  return first('dispatched') ?? first('delivered') ?? null
}

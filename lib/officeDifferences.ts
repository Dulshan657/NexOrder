// NX-0053: what the office sees on the Differences screen.
//
// Two kinds of item need the office after picking:
//   - a pick difference: an imported line shipped short, or more found on a shelf
//     than the system showed (pick_differences);
//   - an invoice changed in QuickBooks after picking started, which the import
//     stored instead of editing the order (qb_invoice_imports.flagged_change).
// This module turns what list-office-differences returns into rows to show, and
// splits them into To do and Done. The shapes come from the edge function's module.

import type {
  InvoiceChange,
  InvoiceFlagItem,
  OfficeDifferencesPayload,
  PickDifferenceItem,
  ResolveInput,
} from '../supabase/functions/_shared/officeDifferences'

export type { InvoiceChange, InvoiceFlagItem, OfficeDifferencesPayload, PickDifferenceItem, ResolveInput }

export interface OfficeRow {
  key: string
  kind: 'pick' | 'invoice'
  /** What resolve-office-difference takes, without the note: the id and what was shown. */
  resolve: ResolveInput
  /** The invoice number when there is one, else the order id. */
  reference: string
  customer: string
  product: string | null
  lines: string[]
  recount: { bin: string | null } | null
  note: string | null
  when: string
  resolvedAt: string | null
}

const money = (n: number): string => `$${n.toFixed(2)}`

function changeName(d: Exclude<InvoiceChange, { kind: 'customer' }>): string {
  if (d.productName) return d.productName
  return 'qbProductName' in d ? d.qbProductName : `Product ${d.productId}`
}

function describeChange(d: InvoiceChange): string {
  switch (d.kind) {
    case 'customer':
      return 'Customer changed'
    case 'added':
      return `Added: ${changeName(d)} × ${d.quantity}`
    case 'removed':
      return `Removed: ${changeName(d)} × ${d.quantity}`
    case 'altered': {
      const parts: string[] = []
      if (d.from.quantity !== d.to.quantity) parts.push(`${d.from.quantity} → ${d.to.quantity}`)
      if (d.from.unitPrice !== d.to.unitPrice) parts.push(`price ${money(d.from.unitPrice)} → ${money(d.to.unitPrice)}`)
      if (d.packSize) parts.push(`carton ${d.packSize.from ?? 'units'} → ${d.packSize.to ?? 'units'}`)
      return `${changeName(d)}: ${parts.join(', ') || 'changed'}`
    }
  }
}

function pickRow(p: PickDifferenceItem): OfficeRow {
  const line = p.kind === 'short'
    ? `Short: ordered ${p.orderedQty}, shipped ${p.pickedQty}`
    : `Picked more than the system showed at ${p.binCode ?? 'its location'}`
  return {
    key: `pick-${p.id}`,
    kind: 'pick',
    resolve: { kind: 'pick', id: p.id, seen: { pickedQty: p.pickedQty, unrecordedQtyBase: p.unrecordedQtyBase } },
    reference: p.invoiceNumber ?? p.orderId,
    customer: p.customer,
    product: `${p.productSku} · ${p.productName}`,
    lines: [line],
    recount: p.recountNeeded ? { bin: p.binCode } : null,
    note: p.note,
    when: p.createdAt,
    resolvedAt: p.resolvedAt,
  }
}

function invoiceRow(f: InvoiceFlagItem): OfficeRow {
  return {
    key: `invoice-${f.invoiceNumber}`,
    kind: 'invoice',
    resolve: { kind: 'invoice', id: f.invoiceNumber, seen: { changeKey: f.changeKey } },
    reference: f.invoiceNumber,
    customer: f.customer,
    product: null,
    lines: f.differences.map(describeChange),
    recount: null,
    note: null,
    when: f.importedAt,
    resolvedAt: f.resolvedAt,
  }
}

const newestFirst = (pick: (r: OfficeRow) => string) => (a: OfficeRow, b: OfficeRow) => pick(b).localeCompare(pick(a))

/** Rows for the screen: To do (newest first) and Done (most recently done first). */
export function toOfficeDifferences(payload: OfficeDifferencesPayload): { todo: OfficeRow[]; done: OfficeRow[] } {
  const rows = [...payload.picks.map(pickRow), ...payload.invoices.map(invoiceRow)]
  return {
    todo: rows.filter((r) => r.resolvedAt == null).sort(newestFirst((r) => r.when)),
    done: rows.filter((r) => r.resolvedAt != null).sort(newestFirst((r) => r.resolvedAt ?? '')),
  }
}

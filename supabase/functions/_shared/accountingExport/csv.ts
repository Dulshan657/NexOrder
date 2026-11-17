// The accounting export file (NX-0040). PURE.
//
// RFC 4180: every field double-quoted, embedded quotes doubled, CRLF between
// records. A sales-invoice import in Xero or MYOB maps these columns once and
// then reads every batch the same way, so the column order is fixed and tested.
//
// FORMULA GUARD. A spreadsheet treats a cell starting with = + - @ (or a tab or
// CR) as a formula, quoting or not. Customer names and product descriptions are
// typed by people outside the business, so such a cell gets a leading
// apostrophe and is read as text.

import { formatCents } from './money.ts'
import type { ExportRow } from './types.ts'

export const ACCOUNTING_CSV_HEADERS = [
  'OrderNumber',
  'OrderDate',
  'DispatchDate',
  'CustomerName',
  'CustomerABN',
  'BillingEmail',
  'SKU',
  'Description',
  'UOM',
  'Quantity',
  'UnitPriceExGST',
  'LineTotalExGST',
  'TaxCode',
] as const

/** The business's time zone. An order placed at 10:30 pm in Sydney is dated
 *  that day, not the next one as UTC would have it. */
export const EXPORT_TIME_ZONE = 'Australia/Sydney'

const FORMULA_LEAD = /^[=+\-@\t\r]/

export function neutraliseFormula(value: string): string {
  return FORMULA_LEAD.test(value) ? `'${value}` : value
}

export function csvField(value: string): string {
  return `"${neutraliseFormula(value).replace(/"/g, '""')}"`
}

/** DD/MM/YYYY in Sydney time, or '' for a missing or unreadable date. */
export function formatExportDate(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('en-AU', {
    timeZone: EXPORT_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(date)
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `${get('day')}/${get('month')}/${get('year')}`
}

function rowValues(row: ExportRow): string[] {
  return [
    row.orderNumber,
    formatExportDate(row.orderDate),
    formatExportDate(row.dispatchDate),
    row.customerName,
    row.customerAbn,
    row.billingEmail,
    row.sku,
    row.description,
    row.uom,
    String(row.quantity),
    formatCents(row.unitPriceCents),
    formatCents(row.lineTotalCents),
    row.taxCode,
  ]
}

export function toAccountingCsv(rows: ReadonlyArray<ExportRow>): string {
  return [[...ACCOUNTING_CSV_HEADERS], ...rows.map(rowValues)]
    .map((values) => values.map(csvField).join(','))
    .join('\r\n')
}

/** `accounting-export-0007.csv`, so files sort in batch order. */
export function batchFileName(batchNumber: number): string {
  return `accounting-export-${String(batchNumber).padStart(4, '0')}.csv`
}

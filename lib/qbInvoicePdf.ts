// A QuickBooks Online "Tax Invoice" PDF (as positioned text) -> Import PO rows.
//
// Pure: no I/O. The rows are the six columns `parseInvoices` reads, so the server,
// the preview and the commit are the same for a PDF as for a CSV.
//
// The layout is QuickBooks' own: INVOICE and DATE are labelled on the right, the
// customer is one of the INVOICE TO lines, and each item line is one row of separate
// cells under DESCRIPTION QTY RATE GST AMOUNT. Cells are taken by column, never by
// splitting text, because descriptions hold numbers ("4g X 10 X 240").
//
// Like the CSV parser, a doubtful invoice is refused whole, never repaired: every
// line must be whole, QTY x RATE must be its AMOUNT, and the lines must add up to
// SUBTOTAL, so a line that was misread or missed cannot reach an order.

import { normaliseName } from '@/supabase/functions/_shared/qbImport/classifyInvoices'
import type { PdfTextItem } from './pdfTextItems'

export type InvoicePdfResult =
  | { ok: true; invoiceNumber: string; rows: string[][] }
  | { ok: false; reason: string }

interface Row {
  y: number
  items: PdfTextItem[]
}

interface Columns {
  description: number
  qty: number
  rate: number
  gst: number
  amount: number
}

/** Items within this many points of a row's baseline are on that row. */
const ROW_TOLERANCE = 2
/** A value is right-aligned under its heading, so it may start this far left of it. */
const COLUMN_REACH = 40
/** A line's description starts within this many points of DESCRIPTION. */
const DESCRIPTION_INDENT = 8

const TITLE = 'tax invoice'
const GST_VALUES = new Set(['GST', 'GST free'])
const NUMBER = /^(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/
const DATE = /^\d{2}\/\d{2}\/\d{4}$/
const INVOICE_NUMBER = /^\S+$/

class Refusal extends Error {}

const refuse = (reason: string): never => {
  throw new Refusal(reason)
}

const clean = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** Joins the pieces of one line of text; pieces that touch are one word. */
function joinItems(items: readonly PdfTextItem[]): string {
  const sorted = [...items].sort((a, b) => a.x - b.x)
  const text = sorted.reduce((joined, item, index) => {
    if (index === 0) return item.str
    const previous = sorted[index - 1]
    const touching = item.x - (previous.x + previous.width) < 1
    return touching ? joined + item.str : `${joined} ${item.str}`
  }, '')
  return clean(text)
}

function rowsOf(items: readonly PdfTextItem[]): Row[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x)
  return sorted.reduce<Row[]>((rows, item) => {
    const last = rows[rows.length - 1]
    if (last && Math.abs(last.y - item.y) <= ROW_TOLERANCE) {
      return [...rows.slice(0, -1), { y: last.y, items: [...last.items, item] }]
    }
    return [...rows, { y: item.y, items: [item] }]
  }, []).map((row) => ({ ...row, items: [...row.items].sort((a, b) => a.x - b.x) }))
}

const itemNamed = (row: Row, name: string): PdfTextItem | undefined => row.items.find((item) => clean(item.str) === name)

/** The value printed to the right of a label on the same row, such as INVOICE EX1001. */
function labelled(rows: readonly Row[], label: string): { label: PdfTextItem; value: string } | null {
  for (const row of rows) {
    const found = itemNamed(row, label)
    if (!found) continue
    const value = joinItems(row.items.filter((item) => item.x > found.x))
    return { label: found, value }
  }
  return null
}

function findColumns(rows: readonly Row[]): { row: Row; columns: Columns } | null {
  for (const row of rows) {
    const [description, qty, rate, gst, amount] = ['DESCRIPTION', 'QTY', 'RATE', 'GST', 'AMOUNT'].map((name) => itemNamed(row, name))
    if (description && qty && rate && gst && amount) {
      return { row, columns: { description: description.x, qty: qty.x, rate: rate.x, gst: gst.x, amount: amount.x } }
    }
  }
  return null
}

const cents = (value: string): number => Math.round(Number(value.replace(/,/g, '')) * 100)
const money = (centsValue: number): string => (centsValue / 100).toFixed(2)

type Cell = 'description' | 'qty' | 'rate' | 'gst' | 'amount'

function cellOf(item: PdfTextItem, columns: Columns): Cell {
  if (item.x >= columns.amount - COLUMN_REACH) return 'amount'
  if (item.x >= columns.gst - COLUMN_REACH) return 'gst'
  if (item.x >= columns.rate - COLUMN_REACH) return 'rate'
  if (item.x >= columns.qty - COLUMN_REACH) return 'qty'
  return 'description'
}

interface ItemLine {
  description: string
  qty: string
  rate: string
  amount: string
}

/** One row of the item area as a whole line, or null if it is not one. */
function readLine(row: Row, columns: Columns): ItemLine | null {
  const cells: Record<Cell, PdfTextItem[]> = { description: [], qty: [], rate: [], gst: [], amount: [] }
  for (const item of row.items) cells[cellOf(item, columns)].push(item)
  const single = (cell: Cell): string | null => (cells[cell].length === 1 ? clean(cells[cell][0].str) : null)
  const description = joinItems(cells.description)
  const [qty, rate, gst, amount] = [single('qty'), single('rate'), single('gst'), single('amount')]
  const whole =
    description !== '' &&
    qty !== null && NUMBER.test(qty) &&
    rate !== null && NUMBER.test(rate) &&
    gst !== null && GST_VALUES.has(gst) &&
    amount !== null && NUMBER.test(amount)
  return whole ? { description, qty: qty.replace(/,/g, ''), rate: rate.replace(/,/g, ''), amount } : null
}

const startsAtDescription = (row: Row, columns: Columns): boolean =>
  Math.abs(row.items[0].x - columns.description) <= DESCRIPTION_INDENT

/** A number under QTY, RATE or AMOUNT: a line, even if its description is missing. */
const hasLineNumbers = (row: Row, columns: Columns): boolean =>
  row.items.some((item) => ['qty', 'rate', 'amount'].includes(cellOf(item, columns)) && NUMBER.test(clean(item.str)))

/** The item rows of every page, in order, up to the SUBTOTAL row. Page 1's start
 *  after its column heading; later pages carry on from the top. A page's items end
 *  at the first row that does not start in the description column (its footer),
 *  unless that row holds a line's numbers, which is refused rather than dropped. */
function itemRows(pages: readonly Row[][], heading: Row, columns: Columns): Row[] {
  const found: Row[] = []
  for (const [index, rows] of pages.entries()) {
    const start = index === 0 ? rows.indexOf(heading) + 1 : 0
    for (const row of rows.slice(start)) {
      if (itemNamed(row, 'SUBTOTAL')) return found
      if (!startsAtDescription(row, columns)) {
        if (hasLineNumbers(row, columns)) found.push(row)
        break
      }
      found.push(row)
    }
  }
  return found
}

function findCustomer(rows: readonly Row[], heading: Row, labelColumn: number, customerNames: readonly string[]): string {
  const invoiceTo = rows.find((row) => itemNamed(row, 'INVOICE TO'))
  if (!invoiceTo) return refuse('has no INVOICE TO address')
  const candidates = rows
    .filter((row) => row.y < invoiceTo.y && row.y > heading.y)
    .map((row) => joinItems(row.items.filter((item) => item.x < labelColumn)))
    .filter((line) => line !== '')
  const known = new Set(customerNames.map(normaliseName))
  const matches = [...new Set(candidates.filter((line) => known.has(normaliseName(line))))]
  const tried = candidates.map((line) => `"${line}"`).join(', ')
  if (matches.length === 0) return refuse(`is for a customer who is not in the customer list. INVOICE TO reads: ${tried}`)
  if (matches.length > 1) return refuse(`names more than one customer in INVOICE TO (${matches.map((m) => `"${m}"`).join(', ')}), so it is not clear whose order it is`)
  return matches[0]
}

function convert(pages: readonly PdfTextItem[][], customerNames: readonly string[], setNumber: (n: string) => void): string[][] {
  const pageRows = pages.map(rowsOf)
  const first = pageRows[0] ?? []
  if (!first.some((row) => joinItems(row.items).toLowerCase() === TITLE)) {
    return refuse('is not a QuickBooks Tax Invoice (a credit note or another document is not imported)')
  }
  const invoice = labelled(first, 'INVOICE')
  if (!invoice || !INVOICE_NUMBER.test(invoice.value)) return refuse('has no invoice number next to INVOICE')
  setNumber(invoice.value)
  const date = labelled(first, 'DATE')
  if (!date || !DATE.test(date.value)) return refuse(`has no date in DD/MM/YYYY next to DATE${date?.value ? ` (it reads "${date.value}")` : ''}`)
  const subtotal = labelled(pageRows.flat(), 'SUBTOTAL')
  if (!subtotal || !NUMBER.test(subtotal.value)) return refuse('has no SUBTOTAL, so its lines cannot be checked')
  const table = findColumns(first)
  if (!table) return refuse('has no DESCRIPTION QTY RATE GST AMOUNT heading')
  const customer = findCustomer(first, table.row, invoice.label.x, customerNames)

  const lines = itemRows(pageRows, table.row, table.columns).map((row) => {
    const line = readLine(row, table.columns)
    return line ?? refuse(`has a row that is not a whole line: "${joinItems(row.items)}". A long description may have wrapped; shorten it in QuickBooks`)
  })
  if (lines.length === 0) return refuse('has no item lines')
  for (const line of lines) {
    const expected = Math.round(Number(line.qty) * Number(line.rate) * 100)
    if (expected !== cents(line.amount)) {
      refuse(`line "${line.description}" reads ${line.qty} at ${line.rate} = ${line.amount}, which does not add up (${money(expected)})`)
    }
  }
  const total = lines.reduce((sum, line) => sum + cents(line.amount), 0)
  if (total !== cents(subtotal.value)) {
    refuse(`lines add up to ${money(total)} but the SUBTOTAL is ${money(cents(subtotal.value))}, so a line was missed or misread`)
  }
  return lines.map((line) => [invoice.value, date.value, customer, line.description, line.qty, line.rate])
}

export function invoicePdfToRows(
  fileName: string,
  pages: readonly PdfTextItem[][],
  customerNames: readonly string[],
): InvoicePdfResult {
  let invoiceNumber: string | null = null
  try {
    const rows = convert(pages, customerNames, (number) => {
      invoiceNumber = number
    })
    return { ok: true, invoiceNumber: rows[0][0], rows }
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    const name = invoiceNumber ? `${fileName} (invoice ${invoiceNumber})` : fileName
    return { ok: false, reason: `${name} ${error.message}. Nothing from it was imported.` }
  }
}

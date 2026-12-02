// Made-up QuickBooks Online "Tax Invoice" PDFs, as the positioned text pdf.js gives.
// The positions copy the real layout (a page is 595 wide; y grows upward), and every
// name, number and figure is invented: this repo is public.
import type { PdfTextItem } from '../../lib/pdfTextItems'

export interface InvoiceLine {
  description: string
  qty: string
  rate: string
  gst?: 'GST' | 'GST free'
  amount: string
}

export interface InvoiceSpec {
  title?: string
  number?: string | null
  date?: string | null
  invoiceTo?: string[]
  /** Item lines per page. */
  pages: InvoiceLine[][]
  subtotal?: string | null
  /** Extra items placed into the item area of page 1, after its lines. */
  extraItemRows?: PdfTextItem[][]
}

const CHAR = 5
const item = (x: number, y: number, str: string): PdfTextItem => ({ x, y, str, width: str.length * CHAR })
const rightAligned = (rightEdge: number, y: number, str: string): PdfTextItem => item(rightEdge - str.length * CHAR, y, str)

const LINE_STEP = 19

function lineItems(line: InvoiceLine, y: number): PdfTextItem[] {
  const gst = line.gst ?? 'GST free'
  return [
    item(22, y, line.description),
    rightAligned(331, y, line.qty),
    rightAligned(414, y, line.rate),
    item(gst === 'GST' ? 486 : 468, y, gst),
    rightAligned(592, y, line.amount),
  ]
}

const footer = (page: number, of: number): PdfTextItem[] => [
  item(186, 107, 'Title to the goods remains with Example Trading Pty Ltd until the'),
  item(261, 97, 'payment is received in full.'),
  item(183, 37, 'Returns are accepted only for faults and must be lodged within 7 days.'),
  item(288, 17, `Page ${page} of ${of}`),
]

function totals(y: number, subtotal: string | null): PdfTextItem[] {
  return [
    item(18, y, 'Account Name: Example Trading Pty Ltd'),
    item(172, y, 'BSB: 000-000 Account: 000000'),
    ...(subtotal === null ? [] : [item(298, y, 'SUBTOTAL'), rightAligned(592, y, subtotal)]),
    item(18, y - 9, 'Please include the Invoice Number'),
    item(131, y - 9, 'under payment reference'),
    item(298, y - 18, 'GST TOTAL'),
    rightAligned(592, y - 18, '0.00'),
    item(298, y - 37, 'TOTAL'),
    rightAligned(592, y - 37, subtotal ?? '0.00'),
    item(298, y - 68, 'BALANCE DUE'),
    item(25, y - 93, 'Account Name:'),
    item(25, y - 104, 'Example Trading Pty Ltd'),
  ]
}

function firstPageHead(spec: InvoiceSpec): PdfTextItem[] {
  const to = spec.invoiceTo ?? ['Ms Example', 'Harbour Bistro', '1 Example Street', 'Exampletown VIC 3000']
  const number = spec.number === undefined ? 'EX1001' : spec.number
  const date = spec.date === undefined ? '05/03/2026' : spec.date
  return [
    item(18, 747, 'EXAMPLE TRADING PTY LTD'),
    item(18, 733, '1 Sample Road'),
    item(18, 722, 'Exampleville VIC'),
    item(91, 722, '3999'),
    item(18, 698, 'ABN 00000000000'),
    item(18, 653, spec.title ?? 'Tax Invoice'),
    item(18, 632, 'INVOICE TO'),
    ...(number === null ? [] : [item(402, 632, 'INVOICE'), item(489, 632, number)]),
    ...(to[0] ? [item(18, 620, to[0])] : []),
    ...(date === null ? [] : [item(402, 620, 'DATE'), item(489, 620, date)]),
    ...(to[1] ? [item(18, 608, to[1])] : []),
    item(402, 608, 'TERMS'),
    item(489, 608, 'Net 30'),
    ...(to[2] ? [item(18, 595, to[2])] : []),
    item(402, 595, 'DUE DATE'),
    item(489, 595, '04/04/2026'),
    ...to.slice(3).map((line, index) => item(18, 583 - index * 12, line)),
    item(22, 551, 'DESCRIPTION'),
    item(314, 551, 'QTY'),
    item(391, 551, 'RATE'),
    item(487, 551, 'GST'),
    item(554, 551, 'AMOUNT'),
  ]
}

/** One array of text items per page, in the order pdf.js would give them. */
export function invoicePdfPages(spec: InvoiceSpec): PdfTextItem[][] {
  const count = spec.pages.length
  return spec.pages.map((lines, index) => {
    const first = index === 0
    const last = index === count - 1
    const top = first ? 527 : 743
    const rows = lines.map((line, row) => lineItems(line, top - row * LINE_STEP))
    let next = top - lines.length * LINE_STEP
    const extra = first
      ? (spec.extraItemRows ?? []).map((items) => {
          const placed = items.map((it) => ({ ...it, y: next }))
          next -= LINE_STEP
          return placed
        })
      : []
    return [
      ...(first ? firstPageHead(spec) : []),
      ...rows.flat(),
      ...extra.flat(),
      ...(last ? totals(next - 16, spec.subtotal === undefined ? '0.00' : spec.subtotal) : []),
      ...footer(index + 1, count),
    ]
  })
}

/** A row holding only a description: a description wrapped onto a second row. */
export const lineAt = (description: string): PdfTextItem[] => [item(22, 0, description)]

/** A row holding a line's numbers but no description. */
export const numbersOnly = (qty: string, rate: string, amount: string): PdfTextItem[] => [
  rightAligned(331, 0, qty),
  rightAligned(414, 0, rate),
  item(468, 0, 'GST free'),
  rightAligned(592, 0, amount),
]

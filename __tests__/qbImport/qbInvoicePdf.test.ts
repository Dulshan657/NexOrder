import { describe, expect, it } from 'vitest'

import { invoicePdfToRows } from '../../lib/qbInvoicePdf'
import { invoicePdfPages, lineAt, numbersOnly, type InvoiceLine } from '../support/qbInvoicePdfItems'

const CUSTOMERS = ['Harbour Bistro', 'Corner Cafe']

const WIDGET: InvoiceLine = { description: 'Widget Box - 12 x 500g', qty: '3', rate: '12.50', amount: '37.50' }
const GADGET: InvoiceLine = { description: "Gadget 10's - 4g X 10 X 240", qty: '20', rate: '3.70', gst: 'GST', amount: '74.00' }
const BULK: InvoiceLine = { description: 'Example Rice (Bag) - 3 X 5 Kg', qty: '1,200', rate: '0.68', amount: '816.00' }
const BIG: InvoiceLine = { description: 'Example Sauce 450g X 24', qty: '1', rate: '1,234.50', amount: '1,234.50' }
const SMALL: InvoiceLine = { description: 'Example Chutney 450g X 24', qty: '6', rate: '7.95', amount: '47.70' }

const expectRows = (result: ReturnType<typeof invoicePdfToRows>): string[][] => {
  if (result.ok === false) throw new Error(`refused: ${result.reason}`)
  return result.rows
}

const expectReason = (result: ReturnType<typeof invoicePdfToRows>): string => {
  if (result.ok === true) throw new Error('expected a refusal')
  return result.reason
}

describe('invoicePdfToRows', () => {
  it('turns a two-page invoice into one row per line, skipping the header, terms and totals', () => {
    const pages = invoicePdfPages({ pages: [[WIDGET, GADGET, BULK], [BIG, SMALL]], subtotal: '2,209.70' })

    const result = invoicePdfToRows('ex1001.pdf', pages, CUSTOMERS)

    expect(expectRows(result)).toEqual([
      ['EX1001', '05/03/2026', 'Harbour Bistro', 'Widget Box - 12 x 500g', '3', '12.50'],
      ['EX1001', '05/03/2026', 'Harbour Bistro', "Gadget 10's - 4g X 10 X 240", '20', '3.70'],
      ['EX1001', '05/03/2026', 'Harbour Bistro', 'Example Rice (Bag) - 3 X 5 Kg', '1200', '0.68'],
      ['EX1001', '05/03/2026', 'Harbour Bistro', 'Example Sauce 450g X 24', '1', '1234.50'],
      ['EX1001', '05/03/2026', 'Harbour Bistro', 'Example Chutney 450g X 24', '6', '7.95'],
    ])
    expect(result).toMatchObject({ ok: true, invoiceNumber: 'EX1001' })
  })

  it('refuses a line whose quantity times rate is not its amount', () => {
    const wrong = { ...WIDGET, amount: '37.40' }
    const reason = expectReason(invoicePdfToRows('ex1001.pdf', invoicePdfPages({ pages: [[wrong, GADGET]], subtotal: '111.40' }), CUSTOMERS))

    expect(reason).toContain('ex1001.pdf')
    expect(reason).toContain('EX1001')
    expect(reason).toContain('Widget Box - 12 x 500g')
  })

  it('refuses an invoice whose lines do not add up to the subtotal', () => {
    const reason = expectReason(invoicePdfToRows('ex1001.pdf', invoicePdfPages({ pages: [[WIDGET, GADGET]], subtotal: '111.60' }), CUSTOMERS))

    expect(reason).toContain('EX1001')
    expect(reason).toMatch(/subtotal/i)
    expect(reason).toContain('111.50')
    expect(reason).toContain('111.60')
  })

  it('refuses a row that is only a description, and a credit note', () => {
    const wrapped = invoicePdfPages({ pages: [[WIDGET]], subtotal: '37.50', extraItemRows: [lineAt('(continued description)')] })
    expect(expectReason(invoicePdfToRows('ex1001.pdf', wrapped, CUSTOMERS))).toContain('(continued description)')

    const nameless = invoicePdfPages({ pages: [[WIDGET]], subtotal: '37.50', extraItemRows: [numbersOnly('2', '0.00', '0.00')] })
    expect(expectReason(invoicePdfToRows('ex1001.pdf', nameless, CUSTOMERS))).toMatch(/not a whole line/)

    const credit = invoicePdfPages({ title: 'Credit Note', pages: [[WIDGET]], subtotal: '37.50' })
    expect(expectReason(invoicePdfToRows('cn1.pdf', credit, CUSTOMERS))).toMatch(/cn1\.pdf.*tax invoice/i)
  })

  it('refuses an invoice with no number, date or subtotal', () => {
    const read = (spec: Parameters<typeof invoicePdfPages>[0]) => expectReason(invoicePdfToRows('ex.pdf', invoicePdfPages(spec), CUSTOMERS))

    expect(read({ number: null, pages: [[WIDGET]], subtotal: '37.50' })).toMatch(/invoice number/i)
    expect(read({ date: null, pages: [[WIDGET]], subtotal: '37.50' })).toMatch(/date/i)
    expect(read({ date: '2026-03-05', pages: [[WIDGET]], subtotal: '37.50' })).toMatch(/date/i)
    expect(read({ pages: [[WIDGET]], subtotal: null })).toMatch(/subtotal/i)
  })

  it('takes the one INVOICE TO line that is a known customer, and refuses none or two', () => {
    const pages = invoicePdfPages({ pages: [[WIDGET]], subtotal: '37.50' })

    expect(expectRows(invoicePdfToRows('ex.pdf', pages, ['  harbour   BISTRO ']))[0][2]).toBe('Harbour Bistro')

    const none = expectReason(invoicePdfToRows('ex.pdf', pages, ['Corner Cafe']))
    expect(none).toMatch(/not in the customer list/i)
    expect(none).toContain('Ms Example')
    expect(none).toContain('Harbour Bistro')

    const two = expectReason(invoicePdfToRows('ex.pdf', pages, ['Harbour Bistro', 'Ms Example']))
    expect(two).toMatch(/more than one/i)
  })
})

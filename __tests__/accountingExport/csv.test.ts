import { describe, it, expect } from 'vitest'
import { buildExportRows } from '../../supabase/functions/_shared/accountingExport/buildRows'
import {
  ACCOUNTING_CSV_HEADERS,
  toAccountingCsv,
} from '../../supabase/functions/_shared/accountingExport/csv'
import { line, order } from './fixtures'

const records = (csv: string) => csv.split('\r\n')
const quoted = (values: string[]) => values.map((v) => `"${v}"`).join(',')

describe('toAccountingCsv', () => {
  it('writes the fixed header and en-AU dates', () => {
    expect(ACCOUNTING_CSV_HEADERS).toEqual([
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
    ])
    const csv = toAccountingCsv(
      buildExportRows([
        order({ lines: [line({ pickedQty: 3, unitPrice: '1.10', taxCode: 'GST Free' })] }),
      ]),
    )
    const [header, row] = records(csv)
    expect(header).toBe(quoted([...ACCOUNTING_CSV_HEADERS]))
    // 2026-11-02T23:30Z is 3 November in Sydney: the date is the business's, not UTC's.
    expect(row).toBe(
      quoted([
        'ORD-1001',
        '03/11/2026',
        '04/11/2026',
        'Test Bistro',
        '12345678901',
        'accounts@example.test',
        'SKU-001',
        'Test flour 10kg',
        'each',
        '3',
        '1.10',
        '3.30',
        'GST Free',
      ]),
    )
  })

  it('neutralises formula-leading cells', () => {
    const csv = toAccountingCsv(
      buildExportRows([
        order({
          customer: { name: '=HYPERLINK("http://x.test","hi")', abn: null, billingEmail: '@evil' },
          lines: [line({ description: '+1 cmd', sku: '-SKU', uom: '\tcase' })],
        }),
      ]),
    )
    const row = records(csv)[1]
    expect(row).toContain(`"'=HYPERLINK(""http://x.test"",""hi"")"`)
    expect(row).toContain(`"'@evil"`)
    expect(row).toContain(`"'+1 cmd"`)
    expect(row).toContain(`"'-SKU"`)
    expect(row).toContain(`"'\tcase"`)
    // A missing ABN is an empty cell, not the string "null".
    expect(row).not.toContain('null')
  })

  it('never puts an apostrophe on a number it formatted', () => {
    // A credit line would be negative; Excel must still read it as a number.
    const row = toAccountingCsv([
      { ...buildExportRows([order()])[0], quantity: -2, unitPriceCents: -150, lineTotalCents: 300 },
    ]).split('\r\n')[1]
    expect(row).toContain('"-2","-1.50","3.00"')
  })

  it('quotes embedded commas, quotes and newlines', () => {
    const csv = toAccountingCsv(
      buildExportRows([order({ lines: [line({ description: 'Oil, "extra"\nvirgin' })] })]),
    )
    expect(csv).toContain('"Oil, ""extra""\nvirgin"')
  })

  it('writes only the header for no rows', () => {
    expect(records(toAccountingCsv([]))).toHaveLength(1)
  })
})

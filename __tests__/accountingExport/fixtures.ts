// Made-up data for the NX-0040 accounting export tests. No real customer.
import type {
  ExportLineInput,
  ExportOrderInput,
} from '../../supabase/functions/_shared/accountingExport/types'

export function line(over: Partial<ExportLineInput> = {}): ExportLineInput {
  return {
    orderItemId: 1,
    sku: 'SKU-001',
    description: 'Test flour 10kg',
    uom: 'each',
    orderedQty: 5,
    pickedQty: 5,
    unitPrice: '12.50',
    taxCode: 'GST',
    ...over,
  }
}

export function order(over: Partial<ExportOrderInput> = {}): ExportOrderInput {
  return {
    id: 'ORD-1001',
    status: 'dispatched',
    orderDate: '2026-11-02T23:30:00Z', // 3 Nov in Sydney
    dispatchedAt: '2026-11-04T01:00:00Z',
    qbInvoiceNumber: null,
    wentThroughPicking: true,
    customer: { name: 'Test Bistro', abn: '12345678901', billingEmail: 'accounts@example.test' },
    lines: [line()],
    ...over,
  }
}

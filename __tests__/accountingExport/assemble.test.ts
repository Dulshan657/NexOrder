import { describe, it, expect } from 'vitest'
import {
  assembleExportOrders,
  type ItemRow,
  type OrderRow,
} from '../../supabase/functions/_shared/accountingExport/assemble'

const orderRow = (over: Partial<OrderRow> = {}): OrderRow => ({
  id: 'ORD-1',
  status: 'dispatched',
  order_date: '2026-11-01T00:00:00Z',
  status_history: [{ status: 'dispatched', timestamp: '2026-11-03T00:00:00Z' }],
  qb_invoice_number: null,
  horecas: { name: 'Test Cafe', abn: '12345678901', billing_email: null },
  ...over,
})

const itemRow = (over: Partial<ItemRow> = {}): ItemRow => ({
  id: 10,
  order_id: 'ORD-1',
  quantity: 4,
  pack_size: null,
  unit_price: '2.50',
  product_name: 'Test rice 5kg',
  product_sku: 'RICE5',
  product_uoms: null,
  products: { tax_code: 'GST Free' },
  ...over,
})

describe('assembleExportOrders', () => {
  it('sums picks per line and reads the customer, dispatch date and tax code', () => {
    const [o] = assembleExportOrders(
      [orderRow()],
      [itemRow()],
      [
        { order_id: 'ORD-1', order_item_id: 10, picked_qty: 2 },
        { order_id: 'ORD-1', order_item_id: 10, picked_qty: 1 },
      ],
      [],
    )
    expect(o.wentThroughPicking).toBe(true)
    expect(o.dispatchedAt).toBe('2026-11-03T00:00:00Z')
    expect(o.customer).toEqual({ name: 'Test Cafe', abn: '12345678901', billingEmail: null })
    expect(o.lines).toEqual([
      {
        orderItemId: 10,
        sku: 'RICE5',
        description: 'Test rice 5kg',
        uom: 'each',
        orderedQty: 4,
        pickedQty: 3,
        unitPrice: '2.50',
        taxCode: 'GST Free',
      },
    ])
  })

  it('marks an order with only a short-pick record as picked', () => {
    const [o] = assembleExportOrders([orderRow()], [itemRow()], [], ['ORD-1'])
    expect(o.wentThroughPicking).toBe(true)
    expect(o.lines[0].pickedQty).toBe(0)
  })

  it('marks an order with no pick records as never picked', () => {
    const [o] = assembleExportOrders([orderRow()], [itemRow()], [], [])
    expect(o.wentThroughPicking).toBe(false)
  })

  it('names the unit: the UOM code, a pack, or each', () => {
    const orders = assembleExportOrders(
      [orderRow()],
      [
        itemRow({ id: 1, product_uoms: { code: 'carton' }, pack_size: 12 }),
        itemRow({ id: 2, pack_size: 6 }),
        itemRow({ id: 3, pack_size: 1 }),
      ],
      [],
      [],
    )
    expect(orders[0].lines.map((l) => l.uom)).toEqual(['carton', 'pack of 6', 'each'])
  })

  it('keeps the orders in the order given and tolerates a missing customer', () => {
    const orders = assembleExportOrders(
      [orderRow({ id: 'B', horecas: null }), orderRow({ id: 'A' })],
      [],
      [],
      [],
    )
    expect(orders.map((o) => o.id)).toEqual(['B', 'A'])
    expect(orders[0].customer).toEqual({ name: '', abn: null, billingEmail: null })
  })

  it('defaults a missing tax code to GST', () => {
    const [o] = assembleExportOrders([orderRow()], [itemRow({ products: null })], [], [])
    expect(o.lines[0].taxCode).toBe('GST')
  })
})

// Database rows → export input (NX-0040). PURE.
//
// The accounting-export Edge Function selects these rows with the service role
// and hands them here; nothing in this file knows about Supabase. Kept apart
// from the function so the mapping (the pick sums, the unit name, the tax code
// fallback) is unit-tested rather than trusted.

import { dispatchedAtFromHistory } from './eligibility.ts'
import { DEFAULT_TAX_CODE, TAX_CODES, type ExportOrderInput, type Money, type TaxCode } from './types.ts'

export interface OrderRow {
  id: string
  status: string
  order_date: string
  status_history: unknown
  qb_invoice_number: string | null
  horecas: { name: string | null; abn: string | null; billing_email: string | null } | null
}

export interface ItemRow {
  id: number
  order_id: string
  quantity: number
  pack_size: number | null
  unit_price: Money
  product_name: string
  product_sku: string
  product_uoms: { code: string | null } | null
  products: { tax_code: string | null } | null
}

export interface PickRow {
  order_id: string
  order_item_id: number
  picked_qty: number
}

export function uomLabel(code: string | null | undefined, packSize: number | null): string {
  if (code && code.trim() !== '') return code.trim()
  if (packSize !== null && packSize > 1) return `pack of ${packSize}`
  return 'each'
}

function taxCodeOf(value: string | null | undefined): TaxCode {
  return (TAX_CODES as ReadonlyArray<string>).includes(value ?? '') ? (value as TaxCode) : DEFAULT_TAX_CODE
}

/**
 * @param orders           in the order the caller wants them exported
 * @param items            order_items for those orders
 * @param picks            pick_progress rows for those orders
 * @param shortPickOrderIds orders with any pick_differences row (NX-0029): they
 *                          went through picking even if no unit was picked
 */
export function assembleExportOrders(
  orders: ReadonlyArray<OrderRow>,
  items: ReadonlyArray<ItemRow>,
  picks: ReadonlyArray<PickRow>,
  shortPickOrderIds: ReadonlyArray<string>,
): ExportOrderInput[] {
  const pickedByItem = new Map<number, number>()
  const pickedOrders = new Set<string>(shortPickOrderIds)
  for (const p of picks) {
    pickedOrders.add(p.order_id)
    pickedByItem.set(p.order_item_id, (pickedByItem.get(p.order_item_id) ?? 0) + Number(p.picked_qty))
  }

  const itemsByOrder = new Map<string, ItemRow[]>()
  for (const item of items) {
    const list = itemsByOrder.get(item.order_id) ?? []
    list.push(item)
    itemsByOrder.set(item.order_id, list)
  }

  return orders.map((o) => ({
    id: o.id,
    status: o.status,
    orderDate: o.order_date,
    dispatchedAt: dispatchedAtFromHistory(o.status_history),
    qbInvoiceNumber: o.qb_invoice_number,
    wentThroughPicking: pickedOrders.has(o.id),
    customer: {
      name: o.horecas?.name ?? '',
      abn: o.horecas?.abn ?? null,
      billingEmail: o.horecas?.billing_email ?? null,
    },
    lines: (itemsByOrder.get(o.id) ?? []).map((item) => ({
      orderItemId: item.id,
      sku: item.product_sku,
      description: item.product_name,
      uom: uomLabel(item.product_uoms?.code, item.pack_size),
      orderedQty: Number(item.quantity),
      pickedQty: pickedByItem.get(item.id) ?? 0,
      unitPrice: item.unit_price,
      taxCode: taxCodeOf(item.products?.tax_code),
    })),
  }))
}

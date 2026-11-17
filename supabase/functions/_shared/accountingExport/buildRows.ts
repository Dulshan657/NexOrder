// Order → CSV rows for the accounting export (NX-0040). PURE.
//
// One row per order line that actually shipped. On an order that went through
// picking the quantity is what was PICKED, not what was ordered: a short pick
// bills the customer for what left the building, and a line with nothing picked
// emits no row. An order never picked in NexOrder (a tenant without the
// warehouse module, or picking skipped) has no other quantity than the ordered
// one, so it bills that (NX-0040 revision, owner 2026-11-17).

import { toCents } from './money.ts'
import type { ExportLineInput, ExportOrderInput, ExportRow } from './types.ts'

/** The quantity a line bills, in LINE units. */
export function billedQuantity(order: ExportOrderInput, line: ExportLineInput): number {
  return order.wentThroughPicking ? line.pickedQty : line.orderedQty
}

export function buildExportRows(orders: ReadonlyArray<ExportOrderInput>): ExportRow[] {
  return orders.flatMap((order) =>
    [...order.lines]
      .sort((a, b) => a.orderItemId - b.orderItemId)
      .filter((line) => billedQuantity(order, line) > 0)
      .map((line): ExportRow => {
        const unitPriceCents = toCents(line.unitPrice)
        const quantity = billedQuantity(order, line)
        return {
          orderNumber: order.id,
          orderDate: order.orderDate,
          dispatchDate: order.dispatchedAt,
          customerName: order.customer.name,
          customerAbn: order.customer.abn ?? '',
          billingEmail: order.customer.billingEmail ?? '',
          sku: line.sku,
          description: line.description,
          uom: line.uom,
          quantity,
          unitPriceCents,
          lineTotalCents: unitPriceCents * quantity,
          taxCode: line.taxCode,
        }
      }),
  )
}

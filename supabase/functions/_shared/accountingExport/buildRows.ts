// Order → CSV rows for the accounting export (NX-0040). PURE.
//
// One row per order line that actually shipped. The quantity is what was
// PICKED, not what was ordered: a short pick bills the customer for what left
// the building. A line with nothing picked is not billed and emits no row.

import { toCents } from './money.ts'
import type { ExportOrderInput, ExportRow } from './types.ts'

export function buildExportRows(orders: ReadonlyArray<ExportOrderInput>): ExportRow[] {
  return orders.flatMap((order) =>
    [...order.lines]
      .sort((a, b) => a.orderItemId - b.orderItemId)
      .filter((line) => line.pickedQty > 0)
      .map((line): ExportRow => {
        const unitPriceCents = toCents(line.unitPrice)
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
          quantity: line.pickedQty,
          unitPriceCents,
          lineTotalCents: unitPriceCents * line.pickedQty,
          taxCode: line.taxCode,
        }
      }),
  )
}

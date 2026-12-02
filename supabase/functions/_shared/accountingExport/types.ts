// Accounting export (NX-0040): the shapes shared by the Edge Function and the browser.
//
// PURE. No Deno, no IO, relative imports carry `.ts`. The `accounting-export`
// function builds the file from these modules and the Accounting Export screen
// previews with the very same ones, so what the operator sees is the file.

/** Per-product tax treatment. Prices in NexOrder are ex-GST; the accounting
 *  system applies the tax from this code. Mirrors the CHECK on products.tax_code. */
export type TaxCode = 'GST' | 'GST Free'

export const TAX_CODES: ReadonlyArray<TaxCode> = ['GST', 'GST Free']

export const DEFAULT_TAX_CODE: TaxCode = 'GST'

/** A NUMERIC column as PostgREST hands it back: a string on most paths, a
 *  number on some. Both are accepted and parsed without float arithmetic. */
export type Money = string | number

export interface ExportLineInput {
  orderItemId: number
  /** Snapshot taken when the order was placed (order_items.product_sku). */
  sku: string
  /** Snapshot taken when the order was placed (order_items.product_name). */
  description: string
  /** The line's unit of sale: the UOM code, or 'each' for a single-unit line. */
  uom: string
  /** order_items.quantity, in LINE units. Not exported; kept for the screen. */
  orderedQty: number
  /** Σ pick_progress.picked_qty for this line, in LINE units (mig 00035). */
  pickedQty: number
  /** order_items.unit_price: per LINE unit, ex-GST, promotions already applied. */
  unitPrice: Money
  taxCode: TaxCode
}

export interface ExportOrderInput {
  id: string
  status: string
  orderDate: string
  /** When the order left the building (status_history), or null if unknown. */
  dispatchedAt: string | null
  /** Set on an order imported FROM QuickBooks (NX-0026/0029). Never exported. */
  qbInvoiceNumber: string | null
  /** The order has any pick_progress or pick_differences row. When false, it was
   *  never picked in NexOrder (no warehouse module, or picking skipped) and every
   *  line bills its ordered quantity. */
  wentThroughPicking: boolean
  customer: {
    name: string
    abn: string | null
    billingEmail: string | null
  }
  lines: ExportLineInput[]
}

/** One CSV record: one shipped order line. Money is integer cents. */
export interface ExportRow {
  orderNumber: string
  orderDate: string
  dispatchDate: string | null
  customerName: string
  customerAbn: string
  billingEmail: string
  sku: string
  description: string
  uom: string
  quantity: number
  unitPriceCents: number
  lineTotalCents: number
  taxCode: TaxCode
}

/** A release reason is mandatory: it is the only record of why a batch went back. */
export const RELEASE_REASON_MIN = 5
export const RELEASE_REASON_MAX = 500

/** Most orders one batch may hold, and most the queue lists at once. */
export const MAX_ORDERS_PER_BATCH = 500
export const PENDING_LIST_LIMIT = 500

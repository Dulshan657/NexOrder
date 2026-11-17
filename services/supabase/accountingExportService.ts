// Client for the accounting-export Edge Function (NX-0040). The tables behind it
// are service-role only, so every read and write goes through the function.
import { supabase } from '@/lib/supabase'
import { extractFunctionErrorMessage } from '@/lib/functionError'

export interface PendingExportOrder {
  orderId: string
  status: string
  orderDate: string
  dispatchedAt: string | null
  customerName: string
  lineCount: number
  totalCents: number
  /** Never picked in NexOrder, so it bills the ordered quantity. */
  billsOrderedQty: boolean
}

export interface ExportBatch {
  id: number
  batchNumber: number
  fileName: string
  createdAt: string
  createdByName: string | null
  orderCount: number
  rowCount: number
  releasedAt: string | null
  releasedByName: string | null
  releaseReason: string | null
  /** Orders whose billing changed after this batch was exported. */
  changedOrderIds: string[]
}

export interface ExportQueue {
  pending: PendingExportOrder[]
  pendingTruncated: boolean
  batches: ExportBatch[]
}

export interface ExportFile {
  batchId: number
  batchNumber: number
  fileName: string
  csv: string
}

async function call<T>(body: Record<string, unknown>, fallback: string): Promise<T> {
  const { data, error } = await supabase.functions.invoke<T>('accounting-export', { body })
  if (error) throw new Error(await extractFunctionErrorMessage(error, fallback))
  if (!data) throw new Error(fallback)
  return data
}

export function fetchExportQueue(): Promise<ExportQueue> {
  return call<ExportQueue>({ action: 'list' }, 'The accounting export queue could not be loaded.')
}

export function createExportBatch(orderIds: string[]): Promise<ExportFile> {
  return call<ExportFile>({ action: 'create_batch', orderIds }, 'The export could not be created.')
}

export function downloadExportBatch(batchId: number): Promise<ExportFile> {
  return call<ExportFile>({ action: 'download', batchId }, 'The export file could not be downloaded.')
}

export function releaseExportBatch(batchId: number, reason: string): Promise<{ orderIds: string[] }> {
  return call<{ orderIds: string[] }>(
    { action: 'release', batchId, reason },
    'The batch could not be released.',
  )
}

/** Hand the browser a file to save. The CSV is saved exactly as the server stored it. */
export function saveCsvFile(file: Pick<ExportFile, 'csv' | 'fileName'>): void {
  const blob = new Blob([file.csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = file.fileName
  a.click()
  URL.revokeObjectURL(url)
}

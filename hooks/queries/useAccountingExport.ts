import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  createExportBatch,
  downloadExportBatch,
  fetchExportQueue,
  releaseExportBatch,
} from '@/services/supabase/accountingExportService'
import { updateSettings } from '@/services/supabase/settingsService'
import { settingsKeys } from './useSettings'

export const accountingExportKeys = {
  all: ['accounting-export'] as const,
  queue: ['accounting-export', 'queue'] as const,
}

export function useAccountingExportQueue(beforeBatchNumber?: number) {
  return useQuery({
    queryKey: [...accountingExportKeys.queue, beforeBatchNumber ?? null],
    queryFn: () => fetchExportQueue(beforeBatchNumber),
    // A dispatch elsewhere adds to the queue; refetch on focus rather than poll.
    staleTime: 30_000,
  })
}

export function useCreateExportBatch() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (orderIds: string[]) => createExportBatch(orderIds),
    // On failure too: a refusal usually means the queue is stale.
    onSettled: () => qc.invalidateQueries({ queryKey: accountingExportKeys.all }),
  })
}

/** Set or clear the cutover date (app_settings.accounting_export_since, mig 00149).
 *  Admin only: mutate-app-settings refuses anyone else. */
export function useSaveExportCutover() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (since: string | null) => updateSettings({ accounting_export_since: since }),
    onSuccess: (row) => {
      qc.setQueryData(settingsKeys.all, row)
      qc.invalidateQueries({ queryKey: accountingExportKeys.all })
    },
  })
}

export function useDownloadExportBatch() {
  return useMutation({ mutationFn: (batchId: number) => downloadExportBatch(batchId) })
}

export function useReleaseExportBatch() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ batchId, reason }: { batchId: number; reason: string }) =>
      releaseExportBatch(batchId, reason),
    onSettled: () => qc.invalidateQueries({ queryKey: accountingExportKeys.all }),
  })
}

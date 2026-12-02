// Accounting Export (NX-0040). Dispatched orders wait here until an Admin or
// Manager downloads them as one CSV for the accounting system. Exported orders
// sit in a numbered batch so they cannot be billed twice; an Admin may release a
// batch (reason required) to put its orders back in the queue.
//
// Everything that decides what is billed lives in
// supabase/functions/_shared/accountingExport and runs on the server. This screen
// only lists what the function returns and saves the file it hands back.
import React, { useMemo, useState } from 'react'
import { Download, FileSpreadsheet, RotateCcw, AlertTriangle } from 'lucide-react'
import { UserRole, type User } from '../../types'
import { ADMIN_TAB_LABELS } from '../../lib/adminTabUrl'
import { PageFrame } from '../ui/PageFrame'
import { PageHeader } from '../ui/PageHeader'
import { Button } from '../ui/Button'
import { Callout } from '../ui/Callout'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { Field, Input, Textarea } from '../ui/Field'
import {
  useAccountingExportQueue,
  useCreateExportBatch,
  useDownloadExportBatch,
  useReleaseExportBatch,
  useSaveExportCutover,
} from '../../hooks/queries/useAccountingExport'
import { saveCsvFile, type ExportBatch } from '../../services/supabase/accountingExportService'
import { formatExportDate } from '../../supabase/functions/_shared/accountingExport/csv'
import {
  MAX_ORDERS_PER_BATCH,
  RELEASE_REASON_MIN,
  RELEASE_REASON_MAX,
} from '../../supabase/functions/_shared/accountingExport/types'

const money = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' })
const formatMoney = (cents: number) => money.format(cents / 100)

interface Props {
  currentUser: User
  addToast?: (message: string, type?: 'success' | 'error' | 'info') => void
}

const AccountingExportView: React.FC<Props> = ({ currentUser, addToast }) => {
  const isAdmin = currentUser.role === UserRole.ADMIN
  // Batch history pages backwards; the queue itself always comes from page one.
  const [beforeBatch, setBeforeBatch] = useState<number | undefined>(undefined)
  const queue = useAccountingExportQueue(beforeBatch)
  const createBatch = useCreateExportBatch()
  const download = useDownloadExportBatch()
  const release = useReleaseExportBatch()
  const saveSince = useSaveExportCutover()
  const since = queue.data?.since ?? null
  const [sinceDraft, setSinceDraft] = useState<string | null>(null)
  const sinceValue = sinceDraft ?? since ?? ''

  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [releasing, setReleasing] = useState<ExportBatch | null>(null)
  const [reason, setReason] = useState('')
  const [reasonError, setReasonError] = useState<string | null>(null)

  const pending = queue.data?.pending ?? []
  const batches = queue.data?.batches ?? []

  // Drop selections the queue no longer offers (exported elsewhere, or refreshed).
  const liveSelected = useMemo(
    () => pending.filter((o) => selected.has(o.orderId)).map((o) => o.orderId),
    [pending, selected],
  )
  const selectedTotal = useMemo(
    () => pending.filter((o) => selected.has(o.orderId)).reduce((sum, o) => sum + o.totalCents, 0),
    [pending, selected],
  )
  const allSelected = pending.length > 0 && liveSelected.length === Math.min(pending.length, MAX_ORDERS_PER_BATCH)

  const notify = (message: string, type: 'success' | 'error' | 'info') => addToast?.(message, type)

  const toggle = (orderId: string) => {
    const next = new Set(selected)
    if (next.has(orderId)) next.delete(orderId)
    else next.add(orderId)
    setSelected(next)
  }

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(pending.slice(0, MAX_ORDERS_PER_BATCH).map((o) => o.orderId)))
  }

  const exportSelected = () => {
    if (liveSelected.length === 0) return
    createBatch.mutate(liveSelected, {
      onSuccess: (file) => {
        saveCsvFile(file)
        setSelected(new Set())
        notify(`Batch ${file.batchNumber} exported: ${file.fileName}`, 'success')
      },
      onError: (e) => notify(e instanceof Error ? e.message : 'The export failed.', 'error'),
    })
  }

  const redownload = (batch: ExportBatch) => {
    download.mutate(batch.id, {
      onSuccess: (file) => saveCsvFile(file),
      onError: (e) => notify(e instanceof Error ? e.message : 'The download failed.', 'error'),
    })
  }

  const saveCutover = () => {
    const value = sinceValue === '' ? null : sinceValue
    saveSince.mutate(
      value,
      {
        onSuccess: () => {
          setSinceDraft(null)
          setSelected(new Set())
          notify(value ? `Only orders dispatched from ${formatExportDate(`${value}T12:00:00Z`)} are offered now.` : 'Cutover cleared: every dispatched order is offered.', 'success')
        },
        onError: (e) => notify(e instanceof Error ? e.message : 'The cutover date could not be saved.', 'error'),
      },
    )
  }

  const openRelease = (batch: ExportBatch) => {
    setReleasing(batch)
    setReason('')
    setReasonError(null)
  }

  const confirmRelease = () => {
    if (!releasing) return
    const trimmed = reason.trim()
    if (trimmed.length < RELEASE_REASON_MIN) {
      setReasonError(`Say why, in at least ${RELEASE_REASON_MIN} characters.`)
      return
    }
    release.mutate(
      { batchId: releasing.id, reason: trimmed },
      {
        onSuccess: () => {
          notify(`Batch ${releasing.batchNumber} released. Its orders are back in the queue.`, 'success')
          setReleasing(null)
        },
        onError: (e) => notify(e instanceof Error ? e.message : 'The release failed.', 'error'),
      },
    )
  }

  return (
    <PageFrame>
      <PageHeader
        title={ADMIN_TAB_LABELS['Accounting Export']}
        description="Download dispatched orders as a CSV for your accounting system. Each order is exported once."
        actions={
          <Button
            icon={<FileSpreadsheet size={16} aria-hidden="true" />}
            onClick={exportSelected}
            disabled={liveSelected.length === 0}
            loading={createBatch.isPending}
          >
            Export {liveSelected.length > 0 ? `${liveSelected.length} selected` : 'selected'}
          </Button>
        }
      />

      <section aria-labelledby="ae-cutover-heading" className="rounded-xl border border-stone-200 p-4 space-y-2">
        <h2 id="ae-cutover-heading" className="text-sm font-semibold text-stone-900">Cutover date</h2>
        <p className="text-sm text-stone-600">
          Orders dispatched before this day were invoiced some other way and are never exported. Set it to the day
          you start using this export.
        </p>
        {isAdmin ? (
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <Field label="Dispatched on or after" htmlFor="ae-since">
                <Input
                  id="ae-since"
                  type="date"
                  value={sinceValue}
                  onChange={(e: any) => setSinceDraft(e.target.value)}
                />
              </Field>
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={saveCutover}
              loading={saveSince.isPending}
              disabled={sinceDraft === null || sinceValue === (since ?? '')}
            >
              Save
            </Button>
            {since && (
              <Button size="sm" variant="ghost" onClick={() => setSinceDraft('')}>
                Clear
              </Button>
            )}
          </div>
        ) : (
          <p className="text-sm text-stone-800">
            {since ? `Dispatched on or after ${formatExportDate(`${since}T12:00:00Z`)}` : 'Not set: every dispatched order is offered.'}
            {' '}Only an Admin can change it.
          </p>
        )}
      </section>

      {queue.isError && (
        <Callout tone="danger" title="The queue could not be loaded">
          {queue.error instanceof Error ? queue.error.message : 'Try again in a moment.'}
        </Callout>
      )}

      <section aria-labelledby="ae-pending-heading" className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="ae-pending-heading" className="text-base font-display font-semibold text-stone-900">
            Ready to export
          </h2>
          {liveSelected.length > 0 && (
            <p className="text-sm text-stone-600">
              {liveSelected.length} selected · {formatMoney(selectedTotal)} ex GST
            </p>
          )}
        </div>
        <p className="text-sm text-stone-600">
          One row per line that shipped, at the picked quantity. Prices are ex GST; each row carries the
          product's tax code. Orders imported from QuickBooks are never listed.
        </p>

        {queue.isLoading ? (
          <p className="text-sm text-stone-600">Loading…</p>
        ) : pending.length === 0 ? (
          <Callout tone="neutral" title="Nothing to export">
            Orders appear here once they are dispatched.
          </Callout>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-stone-200">
            <table className="w-full text-sm">
              <thead className="bg-stone-50 text-left text-stone-600">
                <tr>
                  <th scope="col" className="w-10 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label="Select all orders"
                      checked={allSelected}
                      onChange={toggleAll}
                      className="touch-target"
                    />
                  </th>
                  <th scope="col" className="px-3 py-2 font-semibold">Order</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Customer</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Dispatched</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right">Lines</th>
                  <th scope="col" className="px-3 py-2 font-semibold text-right">Total ex GST</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {pending.map((o) => (
                  <tr key={o.orderId} className="hover:bg-stone-50">
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        aria-label={`Select order ${o.orderId}`}
                        checked={selected.has(o.orderId)}
                        onChange={() => toggle(o.orderId)}
                        className="touch-target"
                      />
                    </td>
                    <td className="px-3 py-2 font-mono text-stone-900">
                      {o.orderId}
                      {o.billsOrderedQty && (
                        <span className="ml-2 rounded bg-stone-100 px-1.5 py-0.5 font-sans text-xs text-stone-600">
                          ordered qty
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-stone-800">{o.customerName || '—'}</td>
                    <td className="px-3 py-2 text-stone-700">{formatExportDate(o.dispatchedAt) || '—'}</td>
                    <td className="px-3 py-2 text-right font-mono text-stone-700">{o.lineCount}</td>
                    <td className="px-3 py-2 text-right font-mono text-stone-900">{formatMoney(o.totalCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {queue.data?.pendingTruncated && (
          <p className="text-sm text-stone-600">
            Showing the newest {pending.length}. Export these to see older ones.
          </p>
        )}
        {pending.some((o) => o.billsOrderedQty) && (
          <p className="text-xs text-stone-600">
            <span className="rounded bg-stone-100 px-1.5 py-0.5">ordered qty</span> — never picked in Nex Order,
            so it bills the quantity ordered.
          </p>
        )}
      </section>

      <section aria-labelledby="ae-batches-heading" className="space-y-3">
        <h2 id="ae-batches-heading" className="text-base font-display font-semibold text-stone-900">
          Exported batches
        </h2>
        {beforeBatch !== undefined && (
          <Button variant="ghost" size="sm" onClick={() => setBeforeBatch(undefined)}>
            Back to the newest batches
          </Button>
        )}
        {batches.length === 0 ? (
          <p className="text-sm text-stone-600">No batches yet.</p>
        ) : (
          <ul className="divide-y divide-stone-100 rounded-xl border border-stone-200">
            {batches.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 space-y-1">
                  <p className="font-medium text-stone-900">
                    Batch {b.batchNumber}{' '}
                    <span className="font-mono text-xs text-stone-600">{b.fileName}</span>
                  </p>
                  <p className="text-sm text-stone-600">
                    {formatExportDate(b.createdAt)}
                    {b.createdByName ? ` · ${b.createdByName}` : ''} · {b.orderCount}{' '}
                    {b.orderCount === 1 ? 'order' : 'orders'} · {b.rowCount} {b.rowCount === 1 ? 'line' : 'lines'}
                  </p>
                  {b.releasedAt && (
                    <p className="text-sm text-stone-600">
                      Released {formatExportDate(b.releasedAt)}
                      {b.releasedByName ? ` by ${b.releasedByName}` : ''}: {b.releaseReason}
                    </p>
                  )}
                  {!b.releasedAt && b.changedOrderIds.length > 0 && (
                    <p className="flex items-start gap-1.5 text-sm text-amber-800">
                      <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                      <span>
                        Changed since export: {b.changedOrderIds.join(', ')}. Correct the invoice in your
                        accounting system.
                      </span>
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Download size={14} aria-hidden="true" />}
                    onClick={() => redownload(b)}
                    loading={download.isPending && download.variables === b.id}
                  >
                    Download
                  </Button>
                  {isAdmin && !b.releasedAt && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<RotateCcw size={14} aria-hidden="true" />}
                      onClick={() => openRelease(b)}
                    >
                      Release
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {queue.data?.moreBatches && batches.length > 0 && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setBeforeBatch(batches[batches.length - 1].batchNumber)}
          >
            Show older batches
          </Button>
        )}
      </section>

      <ConfirmDialog
        open={releasing !== null}
        title={releasing ? `Release batch ${releasing.batchNumber}?` : 'Release batch?'}
        tone="danger"
        confirmLabel="Release batch"
        busy={release.isPending}
        onCancel={() => setReleasing(null)}
        onConfirm={confirmRelease}
        message={
          <div className="space-y-3">
            <p>
              Its {releasing?.orderCount ?? 0} orders go back into the queue and can be exported again. Only do
              this if the file was not imported, or you have reversed it in your accounting system.
            </p>
            <Field label="Reason" htmlFor="ae-release-reason" error={reasonError ?? undefined}>
              <Textarea
                id="ae-release-reason"
                value={reason}
                maxLength={RELEASE_REASON_MAX}
                invalid={reasonError !== null}
                onChange={(e: any) => {
                  setReason(e.target.value)
                  setReasonError(null)
                }}
                rows={3}
              />
            </Field>
          </div>
        }
      />
    </PageFrame>
  )
}

export default AccountingExportView

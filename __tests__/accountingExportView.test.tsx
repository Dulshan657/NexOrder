// NX-0040: the Accounting Export screen. It decides nothing about billing (the
// shared module does, on the server); these pin what the operator can DO here:
// export only what is selected, download any batch, and release only as Admin,
// only with a reason.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const { queue, createMutate, downloadMutate, releaseMutate, saveCsvFile, sinceMutate } = vi.hoisted(() => ({
  sinceMutate: vi.fn(),
  queue: vi.fn(),
  createMutate: vi.fn(),
  downloadMutate: vi.fn(),
  releaseMutate: vi.fn(),
  saveCsvFile: vi.fn(),
}))

vi.mock('@/hooks/queries/useAccountingExport', () => ({
  useAccountingExportQueue: () => queue(),
  useCreateExportBatch: () => ({ mutate: createMutate, isPending: false }),
  useDownloadExportBatch: () => ({ mutate: downloadMutate, isPending: false, variables: undefined }),
  useReleaseExportBatch: () => ({ mutate: releaseMutate, isPending: false }),
  useSaveExportCutover: () => ({ mutate: sinceMutate, isPending: false }),
}))
vi.mock('@/services/supabase/accountingExportService', () => ({ saveCsvFile }))

import AccountingExportView from '@/components/admin/AccountingExportView'
import { UserRole } from '@/types'

const admin = { id: 1, name: 'Ada', role: UserRole.ADMIN } as any
const manager = { id: 2, name: 'Max', role: UserRole.MANAGER } as any

const data = {
  pending: [
    {
      orderId: 'ORD-7',
      status: 'dispatched',
      orderDate: '2026-11-01T00:00:00Z',
      dispatchedAt: '2026-11-03T00:00:00Z',
      customerName: 'Test Cafe',
      lineCount: 2,
      totalCents: 4250,
      billsOrderedQty: false,
    },
    {
      orderId: 'ORD-8',
      status: 'delivered',
      orderDate: '2026-11-01T00:00:00Z',
      dispatchedAt: null,
      customerName: 'Test Hotel',
      lineCount: 1,
      totalCents: 1000,
      billsOrderedQty: true,
    },
  ],
  pendingTruncated: false,
  since: '2026-11-01' as string | null,
  moreBatches: false,
  batches: [
    {
      id: 11,
      batchNumber: 3,
      fileName: 'accounting-export-0003.csv',
      createdAt: '2026-11-02T00:00:00Z',
      createdByName: 'Ada',
      orderCount: 1,
      rowCount: 1,
      releasedAt: null,
      releasedByName: null,
      releaseReason: null,
      changedOrderIds: ['ORD-1'],
      changeChecked: true,
    },
  ],
}

beforeEach(() => {
  queue.mockReturnValue({ data, isLoading: false, isError: false })
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('AccountingExportView', () => {
  it('exports only the selected orders', () => {
    render(<AccountingExportView currentUser={manager} />)
    const exportButton = screen.getByRole('button', { name: /Export selected/ })
    expect((exportButton as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select order ORD-8' }))
    fireEvent.click(screen.getByRole('button', { name: /Export 1 selected/ }))
    expect(createMutate).toHaveBeenCalledWith(['ORD-8'], expect.anything())
  })

  it('marks an order that bills its ordered quantity', () => {
    render(<AccountingExportView currentUser={manager} />)
    const row = screen.getByText('ORD-8').closest('tr')!
    expect(row.textContent).toContain('ordered qty')
    expect(screen.getByText('ORD-7').closest('tr')!.textContent).not.toContain('ordered qty')
  })

  it('warns when an exported order changed since export', () => {
    render(<AccountingExportView currentUser={manager} />)
    expect(screen.getByText(/Changed since export: ORD-1/)).toBeTruthy()
  })

  it('lets a Manager download a batch but not release it', () => {
    render(<AccountingExportView currentUser={manager} />)
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    expect(downloadMutate).toHaveBeenCalledWith(11, expect.anything())
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull()
  })

  it('lets an Admin set the cutover date, and only an Admin', () => {
    render(<AccountingExportView currentUser={manager} />)
    expect(screen.queryByLabelText('Dispatched on or after')).toBeNull()
    expect(screen.getByText(/01\/11\/2026/)).toBeTruthy()
    cleanup()

    render(<AccountingExportView currentUser={admin} />)
    const input = screen.getByLabelText('Dispatched on or after') as HTMLInputElement
    expect(input.value).toBe('2026-11-01')
    fireEvent.change(input, { target: { value: '2026-11-10' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(sinceMutate).toHaveBeenCalledWith('2026-11-10', expect.anything())
  })

  it('lets an Admin clear the cutover date', () => {
    render(<AccountingExportView currentUser={admin} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(sinceMutate).toHaveBeenCalledWith(null, expect.anything())
  })

  it('makes an Admin give a reason before releasing', () => {
    render(<AccountingExportView currentUser={admin} />)
    fireEvent.click(screen.getByRole('button', { name: 'Release' }))
    fireEvent.click(screen.getByRole('button', { name: 'Release batch' }))
    expect(releaseMutate).not.toHaveBeenCalled()
    expect(screen.getByText(/Say why/)).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Xero import failed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Release batch' }))
    expect(releaseMutate).toHaveBeenCalledWith({ batchId: 11, reason: 'Xero import failed' }, expect.anything())
  })
})

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import type { OfficeDifferencesPayload } from '../lib/officeDifferences'
import { ToastProvider } from '../hooks/useToasts'

const getOfficeDifferences = vi.hoisted(() => vi.fn())
const resolveOfficeDifference = vi.hoisted(() => vi.fn())
vi.mock('@/services/supabase/officeDifferencesService', () => ({ getOfficeDifferences, resolveOfficeDifference }))

import OfficeDifferencesView from '../components/inventory/OfficeDifferencesView'

const pick = (over: Partial<OfficeDifferencesPayload['picks'][number]> = {}): OfficeDifferencesPayload['picks'][number] => ({
  id: 1, orderId: 'QB-INV-2', invoiceNumber: 'INV-2', customer: 'Harbour Bistro', productSku: 'URCP500',
  productName: 'Chilli Powder 500g', kind: 'short', orderedQty: 3, pickedQty: 1, unrecordedQtyBase: 0,
  recountNeeded: true, binCode: 'B-1-10-L2', note: null, createdAt: '2026-11-29T10:00:00.000Z', resolvedAt: null, ...over,
})

function renderView() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <OfficeDifferencesView />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('OfficeDifferencesView', () => {
  it('marks a row done and moves it to Done', async () => {
    let resolved = false
    getOfficeDifferences.mockImplementation(async (): Promise<OfficeDifferencesPayload> => ({
      picks: [resolved ? pick({ resolvedAt: '2026-11-30T10:00:00.000Z', note: 'Credit raised' }) : pick()],
      invoices: [],
    }))
    resolveOfficeDifference.mockImplementation(async () => {
      resolved = true
    })

    renderView()

    expect(await screen.findByText('Short: ordered 3, shipped 1')).toBeTruthy()
    expect(screen.getByText('INV-2')).toBeTruthy()
    expect(screen.getByText('Harbour Bistro')).toBeTruthy()
    expect(screen.getByText(/Recount B-1-10-L2/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /mark INV-2 pick difference done/i }))
    fireEvent.change(screen.getByLabelText(/note/i), { target: { value: 'Credit raised' } })
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))

    await waitFor(() => expect(resolveOfficeDifference).toHaveBeenCalledWith({ kind: 'pick', id: 1, seen: { pickedQty: 1, unrecordedQtyBase: 0 }, note: 'Credit raised' }))
    await waitFor(() => expect(screen.queryByText('Short: ordered 3, shipped 1')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: /^done/i }))
    expect(await screen.findByText('Short: ordered 3, shipped 1')).toBeTruthy()
    expect(screen.getByText('Credit raised')).toBeTruthy()
  })
})

import { describe, it, expect } from 'vitest'
import { readAllIn, ROW_CAP } from '../../supabase/functions/_shared/accountingExport/paging'

// A fake PostgREST: answers `.in(ids)` filtered rows, ordered by `key`, but never
// more than ROW_CAP per request — and says nothing when it truncates. This is the
// trap the reviewer found: an un-paged read silently dropped order lines.
function fakeTable(rows: Array<{ id: number; order_id: string }>) {
  const calls: Array<{ ids: string[]; from: number; to: number }> = []
  const page = (ids: string[], from: number, to: number) => {
    calls.push({ ids, from, to })
    const hits = rows.filter((r) => ids.includes(r.order_id)).sort((a, b) => a.id - b.id)
    const end = Math.min(to + 1, from + ROW_CAP)
    return Promise.resolve({ data: hits.slice(from, end), error: null })
  }
  return { page, calls }
}

describe('readAllIn', () => {
  it('reads every row past the 1000-row cap', async () => {
    // 3 orders × 900 lines = 2700 rows in one id chunk.
    const rows = Array.from({ length: 2700 }, (_, i) => ({ id: i + 1, order_id: `O${i % 3}` }))
    const { page } = fakeTable(rows)
    const got = await readAllIn(['O0', 'O1', 'O2'], page)
    expect(got).toHaveLength(2700)
    expect(new Set(got.map((r) => r.id)).size).toBe(2700)
  })

  it('splits a long id list into chunks', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `O${i}`)
    const rows = ids.map((id, i) => ({ id: i + 1, order_id: id }))
    const { page, calls } = fakeTable(rows)
    const got = await readAllIn(ids, page, 100)
    expect(got).toHaveLength(250)
    expect(calls.map((c) => c.ids.length)).toEqual([100, 100, 50])
  })

  it('costs one request for a short answer and none for no ids', async () => {
    const { page, calls } = fakeTable([{ id: 1, order_id: 'O1' }])
    expect(await readAllIn(['O1'], page)).toHaveLength(1)
    expect(calls).toHaveLength(1)
    expect(await readAllIn([], page)).toEqual([])
    expect(calls).toHaveLength(1)
  })

  it('throws rather than return a partial read', async () => {
    const failing = () => Promise.resolve({ data: null, error: { message: 'boom' } })
    await expect(readAllIn(['O1'], failing)).rejects.toThrow('boom')
  })
})

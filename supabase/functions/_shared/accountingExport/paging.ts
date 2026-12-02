// Read every row for a list of ids, past PostgREST's row cap (NX-0040). PURE.
//
// The API answers at most 1000 rows per request and says nothing when it
// truncates. An un-paged `.in(order_id, ids)` over order_items therefore drops
// lines from a large export without an error, and the short file is then locked
// into a batch. Review finding H1. The ids are chunked (URL length), and each
// chunk is paged until a SHORT page. The caller's query MUST be ordered by a
// unique key, or rows can repeat or vanish between pages.
//
// The same reasoning as lib/fetchAllRows.ts, which the frontend uses; that file
// is outside supabase/functions and so cannot be bundled into a function.

export const ROW_CAP = 1000
export const ID_CHUNK = 100

type Page<T> = (
  ids: string[],
  from: number,
  to: number,
) => PromiseLike<{ data: T[] | null; error: { message?: string } | null | unknown }>

export async function readAllIn<T>(
  ids: ReadonlyArray<string>,
  page: Page<T>,
  chunkSize = ID_CHUNK,
): Promise<T[]> {
  const rows: T[] = []
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize)
    for (let from = 0; ; from += ROW_CAP) {
      const { data, error } = await page(chunk, from, from + ROW_CAP - 1)
      if (error) {
        const message = (error as { message?: string }).message ?? String(error)
        throw new Error(message)
      }
      const batch = data ?? []
      rows.push(...batch)
      if (batch.length < ROW_CAP) break
    }
  }
  return rows
}

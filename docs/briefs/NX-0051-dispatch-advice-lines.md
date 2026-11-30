# NX-0051 — the dispatch advice made on dispatch lists what was shipped

```json brief
{
  "id": "NX-0051-dispatch-advice-lines",
  "base": "1eb4914757e5dc11cac5e49cf128a68e3169c357",
  "approved": "2026-11-30 owner",
  "acceptance": [
    { "id": "A1", "check": "loadOrderForDoc with a warehouse locationId returns a line for every order item picked at a bin inside that warehouse, with the picked quantities summed across those bins." },
    { "id": "A2", "check": "loadOrderForDoc with a warehouse locationId leaves out picks made at bins inside a different warehouse, and drops a line picked only there." },
    { "id": "A3", "check": "loadOrderForDoc without a locationId (the Dispatch advice button and the pick slip) returns the same lines as before.", "manual": "a regression test in the same file that passes on base and tip; it is not fail-first by design" },
    { "id": "A4", "check": "Merged and deployed to dev; an order picked at a bin and dispatched on dev gets an automatic dispatch advice that lists its lines.", "manual": "deploy:dev, then a browser walk with the PDF opened from Documents" }
  ],
  "failFirst": [
    { "file": "__tests__/orderDocuments.warehouseAdvice.test.ts", "test": "loadOrderForDoc for one warehouse > lists lines picked at bins inside the warehouse", "proves": ["A1"] },
    { "file": "__tests__/orderDocuments.warehouseAdvice.test.ts", "test": "loadOrderForDoc for one warehouse > leaves out picks made in another warehouse", "proves": ["A2"] }
  ],
  "allow": []
}
```

## Goal

The dispatch advice that `update-order-status` makes automatically when a warehouse marks an order dispatched comes out empty: "0 line(s) · 0 unit(s)", with no product rows. This was seen on every order dispatched on a tenant. Because of it, a tenant cannot send the document it is meant to send with the goods.

The cause:
- `update-order-status` (dispatch branch) calls `loadOrderForDoc(admin, orderId, locationId)` with the fulfilment's `location_id`, which is a **WAREHOUSE**.
- `_shared/orderDocuments.ts` then filters `pick_progress` with `.eq('location_id', locationId)`.
- Picks are recorded against the **bin** they came from (kind SHELF and similar), never against the warehouse row itself. So every pick is filtered out, and the `.filter(... pickByItem.has(it.id))` that follows drops every line.

## Approach

`supabase/functions/_shared/orderDocuments.ts`, `loadOrderForDoc` only:

- When `locationId` is given, read all of the order's `pick_progress` rows. Resolve each distinct pick `location_id` to its warehouse with the existing `inv_root_warehouse(p_location_id)` RPC (migration 00040, already granted to `service_role` and already used by `_shared/fulfillment.ts`). Keep the picks whose warehouse is `locationId`.
- With no `locationId`, nothing changes.
- New test `__tests__/orderDocuments.warehouseAdvice.test.ts`:
  - It uses a fake admin client in the style of `__tests__/shortPick/advanceFulfilments.test.ts`. The fake applies `.eq()` filters for real, so the base's behaviour is reproduced rather than assumed.
  - It stubs the two `esm.sh` imports with `vi.mock`.
  - Its cases: two bins in warehouse W1 and one bin in W2 (A1, A2), and a call with no location (A3).

No migration, no new RPC, no change to `update-order-status`, and no UI change.

## Out of scope

- Advices already made stay empty. They are stored PDFs, and the "Dispatch advice" button in the pick window can make a new one before dispatch. Back-filling them is a separate decision.
- **A line closed short with 0 picked at the warehouse is still left off that warehouse's advice**, because the filter only keeps lines with a pick. Showing "ordered N, shipped 0" for such lines is a separate change.
- The "Other items on this invoice may be packed separately" note for imported orders.
- Any office screen for pick differences.

## FINAL

| Acceptance | Status | Evidence | Note |
|---|---|---|---|
| A1 | claimed | `loadOrderForDoc for one warehouse > lists lines picked at bins inside the warehouse`: on base it gets `[]` (the reported empty advice); it passes on the tip | |
| A2 | claimed | `loadOrderForDoc for one warehouse > leaves out picks made in another warehouse`: on base it gets `[]`; it passes on the tip | |
| A3 | claimed | `loadOrderForDoc for the whole order > lists every line with what was picked anywhere (unchanged by NX-0051)`: passes on base and tip | Regression test, not fail-first by design |
| A4 | claimed | After merge (`c28d9e2`, recorded by NX-0052): on dev, order ORD-1790656738802 was picked at bin MAIN-F01-L01 and dispatched. Its automatic advice (order_documents #43, at warehouse MAIN) lists AYM-SAU-018, ordered 1 and shipped 1, "1 line(s) · 1 unit(s)" | Also walked on the tenant after release `rel-2026-11-30`: QB-TEST-1004 was picked at two bins, and its advice (#28) lists both lines |

Also in this branch, after an independent review:
- A failed `pick_progress` read now throws instead of being read as "nothing picked". This applies to the whole-order load too, so the Dispatch advice button and the pick slip now return an error rather than a misleading document.
- A pick location with no warehouse is logged and left out.
- Tests cover a pick recorded at the warehouse row itself, one `inv_root_warehouse` call per distinct location, and the failed read.

CI's root `tsc` now reaches `orderDocuments.ts` through the new test, so `types/deno-remote.d.ts` gains a declaration for the `pdf-lib` URL. The wildcard shim could not supply `PDFFont` as a type; `pdf-lib` is not a Node dependency, so it cannot be aliased.

Checks on the tip:
- the full unit suite: 490 files and 7,170 tests passed before the follow-ups; the file's 6 tests pass after them;
- `check:edge-types`: 92 functions clean.

### Not claimed

- The 4 empty advices already stored on the tenant are not regenerated.
- A line closed short with 0 picked at a warehouse is still left off that warehouse's advice.
- One RPC per distinct pick location runs in parallel and unbounded. That is fine for today's order sizes, but a very large order would make many calls. If any call fails, the advice is not made (dispatch itself is unaffected; update-order-status catches the error).
- On a line split across warehouses, a per-warehouse advice still shows the whole-order "ordered" quantity, and the location column shows only the last bin's code. Both predate this change.
- Nothing was run against a live database: the tests use a fake client.

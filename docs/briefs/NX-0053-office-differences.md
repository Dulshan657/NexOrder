# NX-0053 — the office sees pick differences and changed invoices, and marks them done

```json brief
{
  "id": "NX-0053-office-differences",
  "base": "c28d9e250056877cefc379213abb58b72274e788",
  "approved": "2026-11-30 owner: \"Go, both as written\"",
  "acceptance": [
    { "id": "A1", "check": "toOfficeDifferences turns pick_differences rows and flagged invoice imports into office rows. A short row reads 'Short: ordered {o}, shipped {p}'. An unrecorded_stock row reads 'Picked more than the system showed at {bin}'. A recount_needed row carries its bin as a recount. An invoice flag reads one line per difference: altered 'Product: {from} → {to}' (and the price when it changed), added 'Added: Product × {qty}', removed 'Removed: Product × {qty}', and customer 'Customer changed'. Rows without resolved_at / flag_resolved_at are To do; the rest are Done, newest first." },
    { "id": "A2", "check": "resolveOfficeDifference: kind 'pick' sets resolved_at, resolved_by and the optional note on an open pick_differences row; kind 'invoice' sets flag_resolved_at on an import whose flagged_change is set and not yet resolved. Anything already done or missing answers CONFLICT, and a resolve writes an audit event." },
    { "id": "A3", "check": "listOfficeDifferences returns every open row plus those done in the last 30 days, each with its order id, invoice number, customer name, product SKU and name, and bin code." },
    { "id": "A4", "check": "The Differences screen shows To do and Done tabs. A To do row shows the order or invoice number, customer, product, what happened, and a recount chip with its bin. 'Mark done' (with an optional note) calls resolve-office-difference, and the row moves to Done." },
    { "id": "A5", "check": "list-office-differences and resolve-office-difference allow Admin and Manager only and need the inventory_dispatch module; the 'Differences' menu entry and tab appear only for Admin and Manager with that module.", "manual": "deploy:dev, then a browser walk as Admin; check:edge-types" },
    { "id": "A6", "check": "Merged and deployed to dev; a short pick made on dev appears on Differences and is marked done.", "manual": "deploy:dev and fn deploy of the two functions, then a browser walk" }
  ],
  "failFirst": [
    { "file": "__tests__/officeDifferences.test.ts", "test": "toOfficeDifferences > describes a short pick, an unrecorded pick and an invoice change, and splits To do from Done", "proves": ["A1"] },
    { "file": "__tests__/officeDifferences.test.ts", "test": "resolveOfficeDifference > marks an open pick difference done with who and a note, and refuses one already done", "proves": ["A2"] },
    { "file": "__tests__/officeDifferences.test.ts", "test": "resolveOfficeDifference > marks a flagged invoice done, and refuses one with nothing flagged", "proves": ["A2"] },
    { "file": "__tests__/officeDifferences.test.ts", "test": "listOfficeDifferences > joins order, customer, product and bin, and leaves out rows done over 30 days ago", "proves": ["A3"] },
    { "file": "__tests__/officeDifferencesView.test.tsx", "test": "OfficeDifferencesView > marks a row done and moves it to Done", "proves": ["A4"] }
  ],
  "allow": []
}
```

## Goal

When an imported order ships short, or a picker finds more on the shelf than the system shows, the pick writes a `pick_differences` row. When a QuickBooks invoice changes after picking has started, the import stores the change in `qb_invoice_imports.flagged_change` and leaves the order alone. Both are meant for the office, so it can amend QuickBooks or recount a bin. But nothing shows them: today they can only be read with SQL. The office needs one list, and a way to say "dealt with".

## Approach

No migration and no grant change. Both tables stay service-role only. The columns this needs already exist: `pick_differences.resolved_at / resolved_by / note` and `qb_invoice_imports.flag_resolved_at`. The import already keeps a resolved flag resolved when the same change is uploaded again, and reopens it on a new change (`runImport.ts commitFlag`).

- **`supabase/functions/_shared/officeDifferences.ts`** (new): `listOfficeDifferences(admin, now)` and `resolveOfficeDifference(admin, input, actor)`, written against the client so they can be unit-tested with a fake one.
- **`supabase/functions/list-office-differences/index.ts`** and **`resolve-office-difference/index.ts`** (new): Admin and Manager, `requireModule('inventory_dispatch')`, a rate limit, and zod input `{ kind: 'pick' | 'invoice', id: number | string, note?: string ≤ 500 }`. The resolve writes `logAuditEvent`. Both are added to `config/moduleOwnership.mjs`.
- **`lib/officeDifferences.ts`** (new): `toOfficeDifferences(payload)`, the pure wording and To do/Done split, shared by the view.
- **`services/supabase/officeDifferencesService.ts`**, **`hooks/queries/useOfficeDifferences.ts`**, **`components/inventory/OfficeDifferencesView.tsx`** (new), in the shape of `DocumentsView`.
- **Wiring:** `lib/adminTabUrl.ts` gets a `Differences` tab (module inventory_dispatch). `components/AdminView.tsx` gets a lazy view gated to Admin and Manager. `components/AppShell.tsx` gets a menu entry next to Documents, for Admin and Manager.

## Out of scope

- The dispatch advice note "Other items on this invoice may be packed separately".
- A to-do count badge in the menu.
- Editing QuickBooks or the order from this screen. It only records that the office dealt with the item.
- Changing who can read the tables directly.
- A Warehouse-role view.

## FINAL

| Acceptance | Status | Evidence | Note |
|---|---|---|---|
| A1 | claimed | `toOfficeDifferences > describes a short pick, an unrecorded pick and an invoice change, and splits To do from Done` fails on base (module absent) and passes on the tip | |
| A2 | claimed | `resolveOfficeDifference > marks an open pick difference done with who and a note, and refuses one already done` and `… > marks a flagged invoice done, and refuses one with nothing flagged`; plus `… > refuses an item that changed after the list was loaded` | After review, an invoice takes no note (there is no column for one; it would only reach the audit row). Resolve also carries what was shown (`seen`) and refuses with CONFLICT if the row changed since |
| A3 | claimed | `listOfficeDifferences > joins order, customer, product and bin, and leaves out rows done over 30 days ago` | |
| A4 | claimed | `OfficeDifferencesView > marks a row done and moves it to Done` | Each Mark done button names its reference and kind |
| A5 | claimed | `check:edge-types` 94 clean. On dev as Admin, the menu shows "Differences", and the page loaded from list-office-differences | A Manager login and a Warehouse refusal were not walked |
| A6 | claimed | Deployed to dev from the branch tip (frontend version VERIFIED, plus both functions). Made-up dev invoice DEVTEST-0053: one line finished short, then a changed copy uploaded. Differences showed "Short: ordered 1, shipped 0" with "Recount MAIN-F04-R11", and "Coconut Milk 140ml: 1 → 2". Both were marked done: pick_differences #145 resolved with its note, qb_invoice_imports.flag_resolved_at set, and two audit events | The walk was on the branch build, before merge; dev is redeployed from main after merge |

### Not claimed

- The PostgREST filters (`or`, `not … is null`, jsonb `eq`) are unit-tested against a fake client. They were exercised for real only by the dev walk.
- The lists are unpaged. Supabase's default row cap would drop the oldest To do rows first past about 1,000 open items.
- A later upload that matches the order again clears a resolved flag (existing import behaviour), so that item leaves Done early. Its audit event remains.
- An invoice's date is when it was first imported, not when it was flagged: there is no flagged-at column.
- Not walked: a Manager login, or a Warehouse user being refused.
- No tenant release. Releasing waits for the owner.

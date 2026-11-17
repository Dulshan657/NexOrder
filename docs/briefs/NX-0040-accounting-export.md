# NX-0040 — Accounting export of dispatched orders

```json brief
{
  "id": "NX-0040-accounting-export",
  "base": "ed0823bbca15cd4506d7713a0a243fcbd8a8bbda",
  "approved": "2026-11-17 owner",
  "acceptance": [
    { "id": "A1", "check": "buildExportRows emits one row per order line. On an order that went through picking (any pick_progress or pick_differences row), quantity = the sum of that line's pick_progress.picked_qty (line units, mig 00035) and a line with nothing picked emits no row. On an order never picked in NexOrder (no warehouse module, or picking skipped), every line bills its ordered quantity (revision 2026-11-17, owner)." },
    { "id": "A2", "check": "Line total = picked qty × unit price, computed in integer cents (no float drift: 3 × 1.10 exports 3.30)." },
    { "id": "A3", "check": "Each row carries the product's tax code ('GST' or 'GST Free'), and prices are labelled ex-GST in the header." },
    { "id": "A4", "check": "The CSV has a fixed column order: OrderNumber, OrderDate, DispatchDate, CustomerName, CustomerABN, BillingEmail, SKU, Description, UOM, Quantity, UnitPriceExGST, LineTotalExGST, TaxCode. Dates are DD/MM/YYYY (en-AU) and every value is RFC-4180 quoted." },
    { "id": "A5", "check": "A cell starting with = + - @ (or tab/CR) is neutralised with a leading apostrophe, so a customer named '=HYPERLINK(...)' cannot run as a formula in Excel." },
    { "id": "A6", "check": "isExportEligible is true only for dispatched/delivered orders that have at least one billable line (a picked line, or any line of an order never picked) and are in no unreleased batch; cancelled is never eligible." },
    { "id": "A7", "check": "An order imported from QuickBooks (orders.qb_invoice_number set, NX-0026/0029) is never eligible: it already exists in the accounting system, and exporting it would bill twice." },
    { "id": "A8", "check": "exportFingerprint changes when a line's picked qty, unit price or tax code changes, or the order is cancelled, and stays the same otherwise. The queue shows 'changed since export' when the stored and current fingerprints differ." },
    { "id": "A9", "check": "The 'AccountingExport' tab opens for Admin and Manager, not for either Sales Rep, Customer or Warehouse, and not on a build without sales_orders." },
    { "id": "A10", "check": "One order cannot sit in two unreleased batches: a partial unique index makes the second claim fail inside the claim transaction, so a race exports it once.", "manual": "rehearsed on dev: two concurrent create_batch calls for the same order; one succeeds and one gets 409" },
    { "id": "A11", "check": "Re-downloading a batch returns byte-identical CSV, because the file is stored at creation and not rebuilt.", "manual": "dev walk: export, change a price, re-download, diff the two files" },
    { "id": "A12", "check": "Releasing a batch is Admin-only, needs a reason, writes an audit_events row and puts its orders back in the queue.", "manual": "dev walk as Admin and as Manager (Manager sees no Release)" },
    { "id": "A13", "check": "The new tables are locked: there are no client write grants, and writes go only through the accounting-export function.", "manual": "npm run check:grants:dev clean, with the tables added to config/lockedTables.mjs" },
    { "id": "A14", "check": "The product form edits the tax code through mutate-product; migration sets every existing product to 'GST'.", "manual": "dev walk: mark one product GST Free, export an order containing it" },
    { "id": "A16", "check": "A cutover date (app_settings.accounting_export_since, revision 2026-11-17, owner) keeps every order dispatched before it out of the export: isExportEligible refuses an order whose dispatch date in Sydney (its order date when no dispatch is recorded) is earlier than the cutover. Blank means no limit." },
    { "id": "A17", "check": "The database enforces the cutover too: acct_export_pending_ids omits, and acct_export_claim refuses (BEFORE_CUTOVER), an order dispatched before it. Only an Admin can set it, on the Accounting Export screen through mutate-app-settings; a Manager sees it read-only.", "manual": "migration 00149 rehearsed rolled back on dev, then applied; dev walk as Admin and Manager" },
    { "id": "A15", "check": "Merged and deployed to dev; /version.json shows the merge sha; owner walks the queue end to end on nexorder.vercel.app.", "manual": "deploy:dev verification + owner walk" }
  ],
  "failFirst": [
    { "file": "__tests__/accountingExport/buildRows.test.ts", "test": "buildExportRows > uses the picked quantity, not the ordered quantity", "proves": ["A1"] },
    { "file": "__tests__/accountingExport/buildRows.test.ts", "test": "buildExportRows > omits a line with nothing picked", "proves": ["A1"] },
    { "file": "__tests__/accountingExport/buildRows.test.ts", "test": "buildExportRows > bills the ordered quantity on an order never picked", "proves": ["A1"] },
    { "file": "__tests__/accountingExport/buildRows.test.ts", "test": "buildExportRows > computes line totals in integer cents", "proves": ["A2"] },
    { "file": "__tests__/accountingExport/buildRows.test.ts", "test": "buildExportRows > carries each product's tax code", "proves": ["A3"] },
    { "file": "__tests__/accountingExport/csv.test.ts", "test": "toAccountingCsv > writes the fixed header and en-AU dates", "proves": ["A3", "A4"] },
    { "file": "__tests__/accountingExport/csv.test.ts", "test": "toAccountingCsv > neutralises formula-leading cells", "proves": ["A5"] },
    { "file": "__tests__/accountingExport/eligibility.test.ts", "test": "isExportEligible > only dispatched or delivered, picked, unbatched orders", "proves": ["A6"] },
    { "file": "__tests__/accountingExport/eligibility.test.ts", "test": "isExportEligible > never a QuickBooks-imported order", "proves": ["A7"] },
    { "file": "__tests__/accountingExport/eligibility.test.ts", "test": "exportFingerprint > changes on qty, price, tax code or cancellation only", "proves": ["A8"] },
    { "file": "__tests__/accountingExport/eligibility.test.ts", "test": "isExportEligible > honours the cutover date in Sydney time", "proves": ["A16"] },
    { "file": "__tests__/adminTabUrl.test.ts", "test": "roleCanOpenTab > AccountingExport opens for Admin and Manager only", "proves": ["A9"] }
  ],
  "allow": []
}
```

## Goal

Give the bookkeeper a file instead of re-keying. Today an order stops inside NexOrder.
The only way out is the Order History CSV, which has one row per order and ordered
quantities, so it is no use for invoicing.

Once an order is dispatched, it shows in an **Accounting Export** queue. An Admin
or Manager picks orders and downloads one CSV, one row per shipped line, ready for a
Xero/MYOB sales-invoice import. Those orders are then marked exported so they cannot
be billed twice.

Owner decisions (interview 2026-11-17):
- a generic file, with no vendor connector;
- eligible on dispatch, with export kept manual;
- an in-app pickup queue;
- part of `sales_orders`, with no new module flag;
- one row per line, at the picked quantity; an order never picked in NexOrder bills
  its ordered quantity (revision, same day: tenants without the warehouse module
  never pick, and neither did 178 of dev's delivered demo orders);
- prices ex-GST, with a new per-product tax code that defaults to `GST`;
- Admin and Manager export, and only an Admin may release a batch;
- an order changed after export gets a warning only;
- (revision, same day, after review) an Admin-set **cutover date**: orders
  dispatched before it are never offered, so a tenant's first export cannot
  re-bill the history it already invoiced by hand.

## Approach

- **Migration** (next free number, `00147` at the time of writing):
  - `products.tax_code TEXT NOT NULL DEFAULT 'GST' CHECK (tax_code IN ('GST','GST Free'))`;
  - `accounting_export_batches`: id, batch_number, created_by/at, the stored `csv`,
    order_count, row_count, released_at/by, release_reason;
  - `accounting_export_orders`: batch_id, order_id, fingerprint and a copy of
    released_at, with a partial unique index on `order_id WHERE released_at IS NULL`;
  - service_role-only RPC `acct_export_claim`, which locks the orders, re-checks
    eligibility (excluding `qb_invoice_number IS NOT NULL`) and inserts the batch
    and its members in one transaction;
  - RLS read for Admin/Manager, and REVOKE every write, TRUNCATE included, from
    `anon` and `authenticated`.
- **A pure, dependency-free module** at `supabase/functions/_shared/accountingExport/`
  (`buildRows.ts`, `csv.ts`, `eligibility.ts`). The Edge Function and the browser
  both import it, like `_shared/poInbox/documentNotes.ts`, so the preview *is* the file.
- **Edge Function `accounting-export`**, with four actions:
  - `list`, `create_batch` and `download`, open to Admin and Manager;
  - `release`, Admin only, reason required.

  It requires `sales_orders`, carries its own rate-limit bucket for `create_batch`
  and `release`, writes `audit_events`, and is registered in `config/moduleOwnership.mjs`.
- **UI** in `components/admin/AccountingExportView.tsx`:
  - a pending table with checkboxes and an "Export selected" button;
  - batch history, with Download for everyone and Release for Admins (`<ConfirmDialog>`);
  - a "changed since export" badge.

  The tab is wired through `lib/adminTabUrl.ts` (`TAB_MODULES` → `sales_orders`,
  `TABS_BY_ROLE`, `ADMIN_TAB_LABELS`), `AdminView.tsx` and the `AppShell.tsx` nav.
  Its lazy import is gated in both files.
- **Products:**
  - a tax code select in the product form;
  - the `mutate-product` zod schema;
  - `lib/adapters.ts`;
  - `Product.taxCode` in `types.ts`.
- **Reuse:**
  - the quoting in `lib/csvExport.ts` `buildCsv`, extended with the formula guard
    rather than forked;
  - `requireAuth`, `logAuditEvent` and `rateLimit` from `_shared`;
  - the `cancel-order` pattern for an Admin-only action with a mandatory reason.
- Deploy order per CLAUDE.md: the function first, then the frontend, then the lockdown.
  Rehearse on dev only.

**Cutover (revision).** Migration `00149` adds
`app_settings.accounting_export_since DATE` (NULL = no limit) and redefines
`acct_export_pending_ids` and `acct_export_claim`, signatures unchanged, to skip or
refuse an order whose Sydney dispatch date is earlier. `00148` is applied, so it is
not edited. The dispatch date is read from `status_history` exactly as
`dispatchedAtFromHistory` reads it, falling back to `order_date`.

## Out of scope

- Any vendor connector (Xero/MYOB/QuickBooks API, OAuth). That is a later brief.
- An automatic export, scheduled email or pull endpoint. Export is manual and in-app.
- Credit notes, or blocking edits and cancellations on exported orders. v1 only warns.
- GST maths. Prices are exported ex-GST with a code, and the accounting system applies tax.
- Any Amadiya change. Releasing this to a tenant is a separate `rel-*` decision, and
  GST-free products must be marked there first.
- Freight, discounts as separate lines, and multi-currency. Promotions are already in `unit_price`.

## FINAL

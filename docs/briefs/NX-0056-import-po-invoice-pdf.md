# NX-0056 — Import PO reads QuickBooks invoice PDFs

```json brief
{
  "id": "NX-0056-import-po-invoice-pdf",
  "base": "58795c02c99cf5b547d1d2fa66235139de787d74",
  "approved": "2026-12-02 owner: \"go\"",
  "acceptance": [
    { "id": "A1", "check": "invoicePdfToRows turns the text of a QuickBooks 'Tax Invoice' PDF into Import PO rows. It writes one row per item line: Invoice Number from 'INVOICE <n>', Invoice Date from 'DATE <DD/MM/YYYY>', the Customer, the line's description as Product, and QTY and RATE with thousands commas removed. A line is read by column (description, QTY, RATE, GST, AMOUNT). Item lines on later pages, which have no column header, are read too. The company header, INVOICE TO address, payment details, terms, page numbers and totals never become rows." },
    { "id": "A2", "check": "invoicePdfToRows refuses the whole invoice, naming its file and invoice number, and passes nothing on, when any of these happen: a line's QTY × RATE differs from its AMOUNT by a cent or more; the lines do not add up to SUBTOTAL to the cent; a row in the item area is not a whole line (for example a description wrapped onto a second row); INVOICE, DATE or SUBTOTAL is missing; the title is not 'Tax Invoice' (for example a credit note)." },
    { "id": "A3", "check": "The Customer is the one INVOICE TO line that matches a known customer name, compared the way the server compares (normaliseName: trim, collapse spaces, fold case). If no line matches, or two or more do (for example the contact person is also a customer), the invoice is refused and the refusal lists the lines it tried." },
    { "id": "A4", "check": "readImportFiles accepts one or more .pdf files and returns one CSV text with the Import PO header once and every invoice's rows, built with the existing excelRowsToCsv, so commas and quotes in names are escaped. It refuses: a PDF with no text layer ('looks like a scanned image'); a PDF chosen together with a CSV or Excel file; more than one CSV or Excel file; and a file over the existing 5 MB limit. A single .csv or .xlsx is read exactly as before by readImportFile." },
    { "id": "A5", "check": "readPdfTextItems loads pdfjs-dist only when a PDF is read, with isEvalSupported false, and returns each page's text items with their x and y. On a PDF made with pdfkit in the test, it returns the drawn strings at their positions." },
    { "id": "A6", "check": "ImportPoView: the file input accepts .csv, .xlsx and .pdf and allows several files. Its label reads 'Choose a CSV, Excel or PDF file'. Choosing two invoice PDFs fetches the customer names (only when a PDF is chosen), sends ONE combined CSV to the existing preview, and shows 'File: 2 PDF invoices'. A refusal is shown in the existing refusal box, and nothing is sent." },
    { "id": "A7", "check": "Merged and deployed to dev. On dev, two made-up invoice PDFs in the QuickBooks layout preview as one import with the right lines. check:csp passes with the pdf.js worker loading under worker-src 'self', and pdf.js is in its own lazy chunk, not the entry chunk.", "manual": "deploy:dev, then a browser walk with made-up PDFs; npm run check:csp; inspect the build output" },
    { "id": "A8", "check": "The converter, run locally on the owner's real QuickBooks invoice PDFs (kept outside this repo), gives the same rows as the hand-typed CSV of the same invoice. That CSV already previews correctly on the tenant.", "manual": "a one-off local run against the private files; the result is recorded in FINAL with no client data" }
  ],
  "failFirst": [
    { "file": "__tests__/qbImport/qbInvoicePdf.test.ts", "test": "invoicePdfToRows > turns a two-page invoice into one row per line, skipping the header, terms and totals", "proves": ["A1"] },
    { "file": "__tests__/qbImport/qbInvoicePdf.test.ts", "test": "invoicePdfToRows > refuses a line whose quantity times rate is not its amount", "proves": ["A2"] },
    { "file": "__tests__/qbImport/qbInvoicePdf.test.ts", "test": "invoicePdfToRows > refuses an invoice whose lines do not add up to the subtotal", "proves": ["A2"] },
    { "file": "__tests__/qbImport/qbInvoicePdf.test.ts", "test": "invoicePdfToRows > refuses a row that is only a description, and a credit note", "proves": ["A2"] },
    { "file": "__tests__/qbImport/qbInvoicePdf.test.ts", "test": "invoicePdfToRows > takes the one INVOICE TO line that is a known customer, and refuses none or two", "proves": ["A3"] },
    { "file": "__tests__/qbImport/readImportFile.test.ts", "test": "readImportFile > reads an invoice PDF instead of refusing it", "proves": ["A4"] },
    { "file": "__tests__/qbImport/readImportFile.test.ts", "test": "readImportFiles > combines two invoice PDFs into one CSV with one header", "proves": ["A4"] },
    { "file": "__tests__/qbImport/readImportFile.test.ts", "test": "readImportFiles > refuses a PDF with no text, and a PDF chosen with a CSV", "proves": ["A4"] },
    { "file": "__tests__/qbImport/pdfTextItems.test.ts", "test": "readPdfTextItems > reads positioned text from a PDF made with pdfkit", "proves": ["A5"] },
    { "file": "__tests__/importPoView.test.tsx", "test": "ImportPoView > previews two invoice PDFs as one import", "proves": ["A6"] }
  ],
  "allow": []
}
```

## Goal

Import PO reads a CSV or Excel export whose columns are still a best guess (`parseInvoices.ts`): no real QuickBooks export has been seen. What the office actually has is the invoice PDF that QuickBooks makes for every sale, all in the same layout. Two real invoices checked on 2026-12-02 (private, not in this repo) carry everything the import needs. Each item line is one row of separate text pieces: description, QTY, RATE, GST and AMOUNT. INVOICE, DATE and SUBTOTAL are labelled. The office should be able to drop the day's invoice PDFs straight into Import PO.

## Approach

Browser only. The PDFs become the same six-column CSV text the import already takes, so the server, the preview, the classifier and the commit are untouched. There is no migration, no function change and no grant change.

- **`package.json`:** add `pdfjs-dist`, pinned exactly to 6.5.438 (current, and well past the 2024 font-eval advisory). It is loaded only by `lib/pdfTextItems.ts`, with `await import(...)`, the way `read-excel-file/browser` is. The worker comes from `pdfjs-dist/build/pdf.worker.min.mjs?url`, a same-origin file, so `worker-src 'self' blob:` in `vercel.ts` already allows it. `isEvalSupported: false`.
- **`lib/pdfTextItems.ts`** (new): `readPdfTextItems(data, loadPdfjs?)` → `{ pages: { x, y, str }[][] }`, or a "no text" refusal when every page is empty. The loader can be injected so the node test can use the legacy build.
- **`lib/qbInvoicePdf.ts`** (new, pure, no I/O): `invoicePdfToRows(fileName, pages, customerNames)`.
  - **Rows:** group items into rows by y. The item area starts after the `DESCRIPTION QTY RATE GST AMOUNT` header on page 1, or at the top of a later page, and ends at the first row holding `SUBTOTAL` or the payment and terms text.
  - **Item line:** a row is a line only if it has, right to left, an amount, `GST` or `GST free`, a rate and a quantity, plus a description in the first column. Descriptions often contain numbers ("4g X 10 X 240"), so cells are taken by column, never by splitting text.
  - **Checks, all refusing the whole invoice:** QTY × RATE = AMOUNT to the cent; Σ AMOUNT = SUBTOTAL to the cent; INVOICE, DATE and SUBTOTAL present; title 'Tax Invoice'.
  - **Customer:** exactly one INVOICE TO line matches a known customer after `normaliseName`, imported from `classifyInvoices.ts`.
  - **Rule:** this follows the parser's rule, "a row is never repaired".
- **`lib/readImportFile.ts`:** add `readImportFiles(files, { customerNames, readPdf })`. PDFs go through the two modules above. The combined rows go to `excelRowsToCsv` with the template header, then the existing `withinLimits`. `readImportFile(file)` keeps its CSV and Excel path, and now sends a lone `.pdf` to the PDF path instead of refusing it.
- **`components/admin/ImportPoView.tsx`:**
  - The input gets `multiple` and `accept` including `.pdf`.
  - The label becomes "Choose a CSV, Excel or PDF file". The two existing tests that find the input by its old label get the new label in their regex; no assertion is removed.
  - For PDFs, customer names come from `queryClient.fetchQuery` on `horecaKeys.all` / `getHoReCas`, so the existing CSV tests never call it.
  - The file line reads "File: N PDF invoices".
- **Tests:** they use made-up invoices only (an invented supplier, customers and products), as text items, plus one small PDF drawn with `pdfkit` (already a dev dependency) for the pdf.js test (`@vitest-environment node`). No client PDF, name or figure enters this public repo.

## Out of scope

- QuickBooks credit notes and adjustment notes are refused, not imported.
- Discount or freight lines with no QTY or RATE: such an invoice is refused (A2) until a real example is seen.
- Scanned or image-only PDFs: no OCR.
- Any other supplier's or accounting package's invoice layout. Only the QuickBooks Online 'Tax Invoice' layout is read.
- The QuickBooks CSV or report export, and the parser's column guess. Both are unchanged.
- **Row numbers:** server errors still name rows of the combined CSV, not PDF pages. The PDF path refuses bad invoices before the server sees them, so these should be rare.
- No tenant release; that waits for the owner.

## FINAL

| Acceptance | Status | Evidence | Note |
|---|---|---|---|
| A1 | claimed | `invoicePdfToRows > turns a two-page invoice into one row per line, skipping the header, terms and totals` fails on base (module absent) and passes on the tip | |
| A2 | claimed | `invoicePdfToRows > refuses a line whose quantity times rate is not its amount`, `… > refuses an invoice whose lines do not add up to the subtotal`, `… > refuses a row that is only a description, and a credit note`; plus `… > refuses an invoice with no number, date or subtotal` | Also refused: a row holding a line's numbers with no description (it would otherwise end the item area unseen) |
| A3 | claimed | `invoicePdfToRows > takes the one INVOICE TO line that is a known customer, and refuses none or two` | |
| A4 | claimed | `readImportFile > reads an invoice PDF instead of refusing it` fails on base by assertion (refused as "Choose a CSV or Excel"); `readImportFiles > combines two invoice PDFs into one CSV with one header` and `… > refuses a PDF with no text, and a PDF chosen with a CSV` fail on base by assertion | Also refused: the same invoice chosen twice. The old "any other kind of file" case now uses `.docx`, since a `.pdf` is read |
| A5 | claimed | `readPdfTextItems > reads positioned text from a PDF made with pdfkit` (legacy build, node); plus refusals for a PDF with no text and a file that is not a PDF | `readPdfTextItems(data, fileName, loadPdfjs?)` takes the file name for its refusal text |
| A6 | claimed | `ImportPoView > previews two invoice PDFs as one import` fails on base by assertion (no such label) and passes on the tip; plus `ImportPoView > shows a refused invoice PDF and sends nothing` and `… > reads a CSV without loading the customer list` | The old label was searched for in one shared helper and one test, both updated; no assertion removed. Customer names come from `horecasQuery`, newly exported from `hooks/queries/useHoReCas.ts` and reused by `useHoReCas` |
| A7 | not-claimed | `npm run build`: pdf.js is its own chunk (`pdf-*.js`, 451 kB), reached only from the ImportPoView chunk, not the entry; the worker is a same-origin asset. `npm run check:csp` OK | Not yet deployed to dev, so the browser path (worker URL, `workerSrc`) has not run in a real browser |
| A8 | claimed | Run locally on the owner's two real invoices (kept outside this repo): both read with every check passing (one page of 7 lines; two pages of 32 lines adding to their subtotal). The first gives rows byte-identical to the hand-typed CSV of it that previews correctly on the tenant | Only the first had a hand-typed CSV to compare against |

### Not claimed

- The pdf.js browser path has not run in a real browser: the tests inject the legacy build or mock the reader. The first real run is the dev walk (A7).
- pdf.js logs a `standardFontDataUrl` warning while reading; text is read without it.
- `@napi-rs/canvas`, pdf.js's optional node-only dependency, moved from 1.0.0 to 1.2.1 in the lockfile. It is not bundled for the browser. `npm audit --omit=dev`: 0 vulnerabilities.
- Only the QuickBooks Online 'Tax Invoice' layout seen in two real invoices is read; QuickBooks template changes would be refused, not misread.
- In one full-suite run, `Import PO > never hides a name silently…` timed out under load (5.5 s); it passes alone on base and tip, and the next full run passed 7375/7375.
- No tenant release. Releasing waits for the owner.

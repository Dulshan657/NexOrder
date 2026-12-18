# NX-0058 — PO Inbox: attachment names Storage rejects no longer stall a mailbox

```json brief
{
  "id": "NX-0058-storage-safe-attachment-names",
  "base": "58795c02c99cf5b547d1d2fa66235139de787d74",
  "approved": "2026-12-18 owner",
  "acceptance": [
    { "id": "A1", "check": "attachmentPath('p', 0, '~WRD0000.jpg') returns 'p/0-_WRD0000.jpg' — the '~' Outlook puts on inline images is replaced, not passed to Storage." },
    { "id": "A2", "check": "attachmentPath replaces non-ASCII letters: 'Müller Bestellung.pdf' becomes 'p/0-M_ller Bestellung.pdf'." },
    { "id": "A3", "check": "For a fixed set of hostile filenames (~, %, #, [], {}, <>, |, ^, `, \", emoji, accented letters, CJK, control chars, slashes, '..'), every key attachmentPath returns matches Supabase Storage's accepted-key pattern /^(\\w|\\/|!|-|\\.|\\*|'|\\(|\\)| |&|\\$|@|=|;|:|\\+|,|\\?)*$/." },
    { "id": "A4", "check": "Names that are already valid keep their spelling ('PO_12345.pdf', 'PO (1).pdf' unchanged), and every existing attachmentPath test passes unchanged." },
    { "id": "A5", "check": "poll-inbox and retry-email-account redeployed to dev; the stuck peterwcrm@outlook.com message is stored (inbound_messages row present) and the account shows no 'Invalid key' error.", "manual": "fn deploy to dev with owner consent, then SQL check on inbound_messages / email_accounts.last_error on dev" }
  ],
  "failFirst": [
    { "file": "__tests__/poInbox.pollDispatch.test.ts", "test": "attachmentPath > replaces the ~ Outlook puts on inline images", "proves": ["A1"] },
    { "file": "__tests__/poInbox.pollDispatch.test.ts", "test": "attachmentPath > replaces non-ASCII letters", "proves": ["A2"] },
    { "file": "__tests__/poInbox.pollDispatch.test.ts", "test": "attachmentPath > always returns a key Supabase Storage accepts", "proves": ["A3"] }
  ],
  "allow": []
}
```

## Goal

Connecting an Outlook mailbox on dev works, but the first poll fails with
`storage upload …/0-~WRD0000.jpg: Invalid key`. Outlook names pasted/inline
images `~WRDnnnn.jpg`, and Supabase Storage refuses `~` (and `%`, `#`, any
non-ASCII letter, …) in an object key. `attachmentPath` only strips slashes,
control characters and `..`, so the name reaches Storage, the upload throws,
the whole message fails, and the poller retries the same message every run —
the mailbox is stuck behind it. Any email with an accented or `~` filename
does the same.

## Approach

`supabase/functions/_shared/poInbox/pollDispatch.ts` only:

- Replace `PATH_UNSAFE` (slashes + control chars) in `attachmentPath` with an
  allow-list: every character outside Storage's accepted key set
  (`A–Z a–z 0–9 _ / ! - . * ' ( ) space & $ @ = ; : + , ?`, minus `/`, which
  must never appear inside a single segment) becomes `_`. Existing steps —
  `..` folding, leading-dot strip, 200-char cap, the all-underscore fallback
  to `attachment-N` — stay as they are.
- Tests added to `__tests__/poInbox.pollDispatch.test.ts`; existing ones
  unchanged.

Already-stored objects are untouched: nothing renames them, and readers
(`archivePaths.ts`, `create-po-document-url`, `extract-po`) find attachments
by listing the prefix, not by recomputing the name.

## Out of scope

- `storagePrefixFor` / the percent-encoded `storage_path_prefix` — Graph and
  Gmail message ids only use characters Storage accepts once decoded, and
  `archivePaths.ts` already handles the encoding asymmetry.
- Making one bad attachment skip instead of failing the whole message.
- Gmail OAuth on dev (its client secrets are still unset).
- Any Amadiya change — `po_inbox` is not enabled there.

## FINAL

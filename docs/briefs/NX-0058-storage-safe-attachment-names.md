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
    { "id": "A4", "check": "Names that are already valid keep their spelling ('PO_12345.pdf', 'PO (1).pdf' unchanged), and every existing attachmentPath test passes unchanged.", "manual": "no test can fail first on unchanged behaviour: the 6 pre-existing attachmentPath tests and the valid-names test pass on both base and tip" },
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

| Acceptance | Status | Evidence | Note |
|---|---|---|---|
| A1 | claimed | `attachmentPath > replaces the ~ Outlook puts on inline images` fails on base, passes on tip (check:brief) | |
| A2 | claimed | `attachmentPath > replaces non-ASCII letters` fails on base, passes on tip (check:brief) | |
| A3 | claimed | `attachmentPath > always returns a key Supabase Storage accepts` fails on base, passes on tip (check:brief) — 15 hostile names, each matched against storage-api's isValidKey pattern | |
| A4 | claimed | manual: the 6 pre-existing `attachmentPath` tests are unchanged and pass on tip; `attachmentPath > keeps names Storage already accepts as they are` (valid names only) passes on base and tip | Revised after gate NO-GO: an earlier revision made this test fail-first via a `#`/`%` case that is A3's behaviour |
| A5 | claimed | 2026-12-18: `poll-inbox` + `retry-email-account` deployed to dev (`uqvekvavkjjurpqtovbq`) from `600137b`, owner consent. One cron-token poll returned `status: ok, newMessages: 3`. The stuck "RE: test" message is stored as `…/0-_WRD0000.jpg`; `email_accounts.last_error` NULL, `consecutive_failures` 0 | Dev's backoff (`next_retry_at`) was reset to now() so the check did not wait 7 min |

### Not claimed

- The new names were not exercised through PO extraction or the PO Inbox viewer: the stuck message was a plain "RE: test", not a purchase order. Readers list the prefix rather than recompute names, so no change is expected, but nothing here proves it in a browser.
- Gmail was not exercised: dev has no Gmail OAuth client, so only the Outlook path ran.
- dev's two functions now run this branch, not `main`, until this merges (or `main` is redeployed); the frontend is untouched.
- Nothing was deployed to Amadiya; `po_inbox` is not enabled there.

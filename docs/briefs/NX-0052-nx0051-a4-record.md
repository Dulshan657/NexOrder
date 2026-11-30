# NX-0052 — record NX-0051's A4 (the dispatch advice walked on dev and on a tenant)

```json brief
{
  "id": "NX-0052-nx0051-a4-record",
  "base": "c28d9e250056877cefc379213abb58b72274e788",
  "approved": "2026-11-30 owner: \"Go, both as written\"",
  "acceptance": [
    { "id": "A1", "check": "NX-0051's FINAL marks A4 claimed, citing the dev walk (an order picked at a bin and dispatched; its automatic advice lists its line) and the tenant walk after release, and drops the line saying A4 is still to do.", "manual": "read the diff of docs/briefs/NX-0051-dispatch-advice-lines.md" }
  ],
  "failFirst": [],
  "allow": []
}
```

## Goal

NX-0051 merged with A4 (deploy to dev, walk a dispatched order's advice) marked not-claimed, because it could only be done after merge. It has now been done, on dev and on the tenant. Its FINAL should say so, so the brief ledger tells the truth.

## Approach

Docs only. In `docs/briefs/NX-0051-dispatch-advice-lines.md`, FINAL section only:
- the A4 row becomes `claimed`, with the evidence;
- a short "A4, after merge" note is added.

Nothing above NX-0051's `## FINAL` is touched. That part is the approved contract.

## Out of scope

- Regenerating the empty advices made on the tenant before the fix.
- Any code change.

## FINAL

| Acceptance | Status | Evidence | Note |
|---|---|---|---|
| A1 | claimed | The diff of `docs/briefs/NX-0051-dispatch-advice-lines.md` changes only its FINAL: the A4 row is `claimed` with the dev and tenant walks | Docs only, so there is no fail-first test |

### Not claimed

- The walks are recorded as observed in the browser. No automated test covers the deployed advice.

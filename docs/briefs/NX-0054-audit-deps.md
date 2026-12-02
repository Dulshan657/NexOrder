# NX-0054 — the production dependency audit passes again

```json brief
{
  "id": "NX-0054-audit-deps",
  "base": "ae1e92e933b632bddc661dfd7d221705d57c47c4",
  "approved": "2026-12-02 owner: \"Yes, go\"",
  "acceptance": [
    { "id": "A1", "check": "package-lock.json resolves cross-spawn to 7.1.2 or later and ws to 8.23.1 or later, the first versions free of GHSA-ghv9-86vm-4v8m and GHSA-37g9-w4hg-h9qr." },
    { "id": "A2", "check": "`npm audit --omit=dev --audit-level=high` exits 0, so CI's 'Dependency audit (prod, high+)' step is green on the PR and on main after merge.", "manual": "the CI step on the PR" },
    { "id": "A3", "check": "Nothing else in the lockfile changes: only the cross-spawn and ws entries differ from base, and their dependency sets are unchanged.", "manual": "git diff --stat on package-lock.json: 6 lines" }
  ],
  "failFirst": [
    { "file": "__tests__/depsAudit.test.ts", "test": "production dependency audit floor > cross-spawn and ws are at or above their patched versions", "proves": ["A1"] }
  ],
  "allow": []
}
```

## Goal

Since 2026-11-30, every CI run, `main` included, fails its `npm audit --omit=dev --audit-level=high` step. Two dependencies that arrive through other packages picked up new advisories:

- `cross-spawn` 7.0.6 is critical. It comes from `@react-three/drei` → `cross-env`.
- `ws` 8.21.0 is high. It comes from `@supabase/supabase-js` → `@supabase/realtime-js`.

With that step red, no PR can merge. That includes the restore of NX-0046/0047/0048/0040 and the Nex voice PRs.

## Approach

- `package-lock.json`: only the `node_modules/cross-spawn` and `node_modules/ws` entries change, each taking the version, resolved URL and integrity that `npm audit fix` chose. Nothing else is regenerated. A plain `npm audit fix` also added unrelated optional Tailwind wasm entries, so those were left out.
- `__tests__/depsAudit.test.ts` reads the lockfile from the repository, not `node_modules`, because the base run uses the tip's `node_modules`. It asserts the two version floors.

## Out of scope

- `package.json`: no direct dependency is added, and no `overrides` entry.
- Dev-only advisories. The CI step uses `--omit=dev`.
- The open Dependabot PRs.

## FINAL

| Acceptance | Status | Evidence | Note |
|---|---|---|---|
| A1 | claimed | `production dependency audit floor > cross-spawn and ws are at or above their patched versions` fails on base (`cross-spawn@7.0.6 >= 7.1.2: expected false`) and passes on the tip | |
| A2 | claimed | locally, after `npm ci` on the tip: `npm audit --omit=dev --audit-level=high` exits 0. The CI step on the PR is the final word | |
| A3 | claimed | `git diff --stat` on `package-lock.json`: 6 insertions, 6 deletions. The `dependencies` of both entries are identical to base | |

Full suite on the tip: 493 files, 7186 tests passed. `npx tsc --noEmit` is clean.

### Not claimed

- No runtime behaviour was exercised. cross-spawn is only used by the `cross-env` CLI under `@react-three/drei`, and ws only by realtime-js's Node transport. The browser bundle does not use either.
- No other advisory was triaged: dev-only dependencies and the open Dependabot PRs.

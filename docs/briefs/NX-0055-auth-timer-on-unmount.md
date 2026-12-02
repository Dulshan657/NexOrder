# NX-0055 — a deferred profile load never runs after AuthProvider unmounts

```json brief
{
  "id": "NX-0055-auth-timer-on-unmount",
  "base": "be65e90c451ae6f991003a4d141b80942fd06f95",
  "approved": "2026-12-02 owner: \"Yes, go\"",
  "acceptance": [
    { "id": "A1", "check": "A profile load deferred from an auth event (the setTimeout in hooks/useAuth.ts) never runs once AuthProvider has unmounted: sign in, unmount straight away, flush timers, and the profile query is never called." },
    { "id": "A2", "check": "CI's 'typecheck · test · build' no longer fails with the unhandled 'ReferenceError: window is not defined' attributed to __tests__/authClearsCacheOnUserChange.test.tsx.", "manual": "CI on this PR, and on the PRs that follow it" }
  ],
  "failFirst": [
    { "file": "__tests__/authClearsCacheOnUserChange.test.tsx", "test": "AuthProvider > never loads a profile after it has unmounted", "proves": ["A1"] }
  ],
  "allow": []
}
```

## Goal

From 2026-12-02, the required CI job `typecheck · test · build` failed at random. It failed in 3 of the last 5 PR runs, with every test passing. The cause was one unhandled error: `ReferenceError: window is not defined`, from `authClearsCacheOnUserChange.test.tsx`.

`useAuth`'s `onAuthStateChange` handler defers the profile load with `setTimeout(…, 0)`, which the no-await rule requires. Nothing cancels that timer when the provider unmounts. A timer left by the file's last test can fire after the jsdom environment has gone.

The same leak exists in the app, though there it is harmless: an unmounted provider issues a profile query whose result nobody reads.

## Approach

- `hooks/useAuth.ts`: keep the id of each deferred timer in a set local to the effect. Clear them all in the effect's cleanup, beside `aliveRef.current = false`. The callback still checks `currentUserIdRef`, as it does now.
- `__tests__/authClearsCacheOnUserChange.test.tsx`: one new test, and `afterEach(cleanup)`. Testing Library's automatic cleanup is off in this repo (no vitest globals; 69 test files add it themselves), and this file never added it. So every test left its provider mounted, and the last one's timer outlived the environment. Found while making the new test pass: the earlier tests' providers were still calling the profile query.

## Out of scope

- Any change to what happens on sign-in, sign-out or a user switch (NX-0045's behaviour).
- `vitest.config.ts`, and `dangerouslyIgnoreUnhandledErrors`. The fix is in the code, not the runner.

## FINAL

| Acceptance | Status | Evidence | Note |
|---|---|---|---|
| A1 | claimed | `AuthProvider > never loads a profile after it has unmounted` fails on base (the profile query was called 4 times, by timers left from earlier tests) and passes on the tip | |
| A2 | not-claimed | | The error was intermittent: 3 of 5 recent PR runs failed. Only the CI runs on this PR and the ones after it can show it has gone |

Full suite on the tip: 497 files, 7207 tests passed, with no unhandled errors. `npx tsc --noEmit` is clean.

### Not claimed

- Other test files that render without `cleanup` were not swept. Only this file was attributed in the CI failures.
- No browser check. The app behaviour on sign-in, sign-out and user switch is unchanged by construction: the timer's body is the same, and it is only cancelled on unmount.

// NX-0054: CI's "Dependency audit (prod, high+)" step fails on any production
// dependency with a high or critical advisory. These two arrive through other
// packages (cross-env -> cross-spawn, realtime-js -> ws), so nothing in
// package.json pins them; this test keeps the lockfile above the patched floor.
//
// It reads the LOCKFILE, not node_modules: the brief check's base run reuses the
// tip's node_modules, so an installed-version test could not fail on the base.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

type LockEntry = { version?: string }
const lock = JSON.parse(
  readFileSync(fileURLToPath(new URL('../package-lock.json', import.meta.url)), 'utf8'),
) as { packages: Record<string, LockEntry> }

/** Every resolved copy of a package, nested ones included. */
function versionsOf(name: string): string[] {
  const suffix = `node_modules/${name}`
  return Object.entries(lock.packages)
    .filter(([path]) => path === suffix || path.endsWith(`/${suffix}`))
    .map(([, entry]) => entry.version ?? '0.0.0')
}

function atLeast(version: string, floor: string): boolean {
  const a = version.split('.').map(Number)
  const b = floor.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  }
  return true
}

// Patched floors: GHSA-ghv9-86vm-4v8m (cross-spawn), GHSA-37g9-w4hg-h9qr (ws 8.x).
const FLOORS: Record<string, string> = { 'cross-spawn': '7.1.2', ws: '8.23.1' }

describe('production dependency audit floor', () => {
  it('cross-spawn and ws are at or above their patched versions', () => {
    for (const [name, floor] of Object.entries(FLOORS)) {
      const versions = versionsOf(name)
      expect(versions.length, `${name} is in the lockfile`).toBeGreaterThan(0)
      // Only the major line the advisory covers is held to the floor.
      for (const v of versions.filter((x) => x.split('.')[0] === floor.split('.')[0])) {
        expect(atLeast(v, floor), `${name}@${v} >= ${floor}`).toBe(true)
      }
    }
  })
})

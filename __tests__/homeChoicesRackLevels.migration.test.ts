import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

// NX-0059: "Give it a home" reads its choices from wie_home_bin_candidate_facts.
// Rack levels are kind SHELF (00072, 00081, 00085), so a function that reads
// only kind BIN can never offer one. Text-parse guard, as inventoryMigration.test.ts:
// the runtime behaviour is pinned by homeChoicesRackLevels.integration.test.ts on dev.

const MIGRATIONS = resolve(__dirname, '..', 'supabase', 'migrations')

/** The body of the newest migration that (re)defines a function. */
function latestDefinition(fn: string): { file: string; body: string } {
  const header = new RegExp(`CREATE\\s+(OR\\s+REPLACE\\s+)?FUNCTION\\s+public\\.${fn}\\s*\\(`, 'i')
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
  for (const file of [...files].reverse()) {
    const sql = readFileSync(resolve(MIGRATIONS, file), 'utf8')
    const m = header.exec(sql)
    if (!m) continue
    const start = m.index
    const open = sql.indexOf('$$', start)
    const close = sql.indexOf('$$', open + 2)
    return { file, body: sql.slice(start, close + 2) }
  }
  throw new Error(`no migration defines ${fn}`)
}

/** SQL with line comments removed, so a commented-out join is not read as code. */
const code = (sql: string): string => sql.replace(/--[^\n]*/g, '')

describe('wie_home_bin_candidate_facts latest definition', () => {
  it('reads rack levels (kind SHELF) as well as bins', () => {
    const { body } = latestDefinition('wie_home_bin_candidate_facts')
    const src = code(body)
    expect(src).not.toMatch(/b\.kind\s*=\s*'BIN'/i)
    const m = /b\.kind\s+IN\s*\(([^)]*)\)/i.exec(src)
    expect(m, 'a b.kind IN (...) filter').not.toBeNull()
    const kinds = m![1].split(',').map((k) => k.trim().replace(/'/g, '').toUpperCase()).sort()
    expect(kinds).toEqual(['BIN', 'SHELF'])
  })

  it('keeps one overload and service_role-only grants', () => {
    const { file } = latestDefinition('wie_home_bin_candidate_facts')
    const sql = readFileSync(resolve(MIGRATIONS, file), 'utf8')
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.wie_home_bin_candidate_facts\(INT,\s*INT,\s*INT,\s*BIGINT\[\]\)\s+FROM PUBLIC, anon, authenticated/i)
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.wie_home_bin_candidate_facts\(INT,\s*INT,\s*INT,\s*BIGINT\[\]\)\s+TO service_role/i)
  })
})

describe('wie_complete_putaway_many_tx latest definition', () => {
  it('saves a requested home before the home rule runs', () => {
    const src = code(latestDefinition('wie_complete_putaway_many_tx').body)
    const insert = src.search(/INSERT INTO public\.product_home_bins/i)
    const rule = src.search(/wie_home_block\s*\(/i)
    expect(insert).toBeGreaterThan(-1)
    expect(rule).toBeGreaterThan(-1)
    expect(insert).toBeLessThan(rule)
  })
})

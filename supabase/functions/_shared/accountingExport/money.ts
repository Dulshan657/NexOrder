// Money as integer cents (NX-0040). PURE.
//
// Prices are NUMERIC(10,2) in the database. Multiplying the float a JS number
// holds is how 3 × 1.10 becomes 3.3000000000000003, so a price is parsed from its
// decimal spelling into whole cents and every sum after that is an integer.

import type { Money } from './types.ts'

/** Parse a price into integer cents, rounding half away from zero at the third
 *  decimal. Throws on anything that is not a plain decimal number. */
export function toCents(value: Money): number {
  const text = typeof value === 'number' ? numberToPlainString(value) : String(value).trim()
  const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(text)
  if (!match || (match[2] === '' && (match[3] ?? '') === '')) {
    throw new Error(`Not a price: ${JSON.stringify(value)}`)
  }
  const [, sign, whole, frac = ''] = match
  const padded = (frac + '000').slice(0, 3)
  const thousandths = Number(whole || '0') * 1000 + Number(padded)
  const cents = Math.floor(thousandths / 10) + (thousandths % 10 >= 5 ? 1 : 0)
  return sign === '-' ? -cents : cents
}

/** Integer cents as a plain decimal with two places: 330 → "3.30". */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(cents)
  const whole = Math.floor(abs / 100)
  const rest = String(abs % 100).padStart(2, '0')
  return `${sign}${whole}.${rest}`
}

function numberToPlainString(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`Not a price: ${n}`)
  // toFixed(6) avoids exponent notation and is exact enough for a 2-place price.
  return n.toFixed(6)
}

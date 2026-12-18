// Pure helpers used by poll-inbox to:
//   * Authenticate the inbound cron request via shared-secret bearer
//   * Build storage paths for archived originals
//   * Map provider error codes to friendly last_error strings
//
// No DB, no fetch — pure logic only. Unit-tested via vitest.

import { readEnv, sanitizeForLog } from './env.ts'
import { GmailError } from './gmail.ts'
import { GraphError } from './graph.ts'

// Every character Supabase Storage will NOT accept in an object key, plus
// '/' (a filename must stay one path segment). An ALLOW-list on purpose:
// storage-api's isValidKey accepts only `\w / ! - . * ' ( ) space & $ @ = ;
// : + , ?` and answers anything else — Outlook's inline `~WRD0000.jpg`, a
// '%', '#', any non-ASCII letter — with 400 `Invalid key`, which fails the
// whole message and stalls the mailbox behind it (NX-0058). `\w` without the
// `u` flag is ASCII-only, matching the server. Control chars and '\' fall
// outside the set too, so they need no separate rule.
const PATH_UNSAFE = /[^A-Za-z0-9_!\-.*'() &$@=;:+,?]/g

/**
 * Constant-time compare for two short strings. Defends against timing
 * attacks on the cron token comparison.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let mismatch = 0
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return mismatch === 0
}

/**
 * Validate the Authorization header against POLL_INBOX_CRON_TOKEN.
 * Returns true on match; false on any error (missing token, wrong scheme,
 * wrong value, env not configured).
 */
export function isAuthorizedCronCall(authHeader: string | null): boolean {
  if (!authHeader) return false
  const expected = readEnv('POLL_INBOX_CRON_TOKEN')
  if (!expected) {
    console.warn('[poll-inbox] POLL_INBOX_CRON_TOKEN not configured — refusing all calls')
    return false
  }
  const match = authHeader.match(/^Bearer\s+(.+)$/i)
  if (!match) return false
  return constantTimeEquals(match[1].trim(), expected)
}

/**
 * Compute the storage path prefix for an inbound message.
 *   po-archive/{accountId}/{providerMessageId}/
 */
export function storagePrefixFor(accountId: string, providerMessageId: string): string {
  // providerMessageId may contain URL-safe characters (Microsoft uses /);
  // encode it so the path is filesystem-safe.
  const safeMsgId = encodeURIComponent(providerMessageId)
  return `${accountId}/${safeMsgId}`
}

/**
 * Compute the in-bucket key for the original .eml-equivalent archive of an
 * inbound message. Gmail gives us a JSON payload, Graph gives us a JSON
 * envelope — we store both as application/json named `original.json` so
 * the archive layer is provider-independent.
 */
export function originalPath(prefix: string): string {
  return `${prefix}/original.json`
}

/**
 * Compute the in-bucket key for an attachment, derived from its filename.
 * Filename is sanitized to remove path traversal sequences and reserved
 * characters; if every character is stripped we fall back to a positional
 * fallback name so the upload still works.
 */
export function attachmentPath(prefix: string, index: number, filename: string): string {
  const cleaned = filename
    .replace(/\\/g, '/')                       // normalize Windows slashes
    .replace(/\.\.+/g, '_')                    // strip parent-dir traversal
    .replace(PATH_UNSAFE, '_')                 // anything Storage rejects, and slashes
    .replace(/^\.+/, '_')                      // strip leading dots (hidden files)
    .slice(0, 200)
    .trim()
  // Treat "every char became underscore" the same as empty — a filename
  // like '////' shouldn't pass through as '____'.
  const hasSignal = cleaned && /[^_]/.test(cleaned)
  const safe = hasSignal ? cleaned : `attachment-${index}`
  return `${prefix}/${index}-${safe}`
}

/**
 * True only when a provider explicitly told us the OAuth grant is dead and
 * the mailbox genuinely needs re-authorization (revoked/expired refresh
 * token). The poller treats this as a real disconnect (status='error' +
 * Reconnect CTA). EVERY other failure — timeouts, 5xx, 429, network errors,
 * decryption hiccups, unknown throws — returns false so the account stays
 * active and is retried with backoff. When in doubt we keep the mailbox
 * signed in rather than disconnecting it on a transient blip.
 */
export function isReauthError(err: unknown): boolean {
  if (err instanceof GmailError || err instanceof GraphError) {
    return err.needsReauth
  }
  return false
}

/**
 * Backoff before the next poll after a transient failure. Capped exponential
 * on the 1-minute cron cadence: 1, 2, 4, 8, 16, 32, then 60 min for every
 * subsequent attempt. The account stays active throughout — this only paces
 * the retries so a persistently-degraded provider isn't hammered every minute.
 */
export function retryBackoffMs(consecutiveFailures: number): number {
  const BASE_MS = 60_000
  const MAX_MS = 60 * 60_000
  const exponent = Math.min(Math.max(consecutiveFailures - 1, 0), 6)
  return Math.min(BASE_MS * 2 ** exponent, MAX_MS)
}

/**
 * Best-effort short, human-readable summary of a provider error to store
 * in email_accounts.last_error. Avoids dumping raw provider JSON.
 */
export function formatLastError(err: unknown): string {
  if (err instanceof Error) {
    return sanitizeForLog(`${err.name}: ${err.message}`, 240)
  }
  return sanitizeForLog(String(err), 240)
}

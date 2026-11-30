// Edge Function: resolve-office-difference (NX-0053)
//
// POST { kind: 'pick', id: number, seen: { pickedQty, unrecordedQtyBase }, note? }
//    | { kind: 'invoice', id: string, seen: { changeKey } }  -> { ok: true }
//
// An Admin or Manager marks a pick difference or a changed invoice as dealt with.
// Nothing about stock or the order changes. An item already done, or missing,
// answers CONFLICT, and so does one that changed since the list was loaded (`seen`
// no longer matches). An invoice takes no note: there is no column for one. The
// resolve is audit-logged.

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.103.0'
import { z } from 'https://esm.sh/zod@3.23.8'
import { requireAuth, type UserRole } from '../_shared/auth.ts'
import { EdgeFunctionError, errorResponse, isEdgeFunctionError } from '../_shared/errors.ts'
import { corsHeadersFor } from '../_shared/cors.ts'
import { checkRateLimit } from '../_shared/rateLimit.ts'
import { requireModule } from '../_shared/modules.ts'
import { resolveOfficeDifference } from '../_shared/officeDifferences.ts'

const ALLOWED: ReadonlyArray<UserRole> = ['Admin', 'Manager']

const qty = z.number().finite().min(0)
const inputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pick'),
    id: z.number().int().positive(),
    seen: z.object({ pickedQty: qty, unrecordedQtyBase: qty }).strict(),
    note: z.string().max(500).optional(),
  }).strict(),
  z.object({
    kind: z.literal('invoice'),
    id: z.string().trim().min(1).max(100),
    seen: z.object({ changeKey: z.string().min(1).max(100_000) }).strict(),
  }).strict(),
])

serve(async (req: Request) => {
  const corsHeaders = corsHeadersFor(req)
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    requireModule('inventory_dispatch')
    const auth = await requireAuth(req, { allowedRoles: ALLOWED })
    const rl = await checkRateLimit(`resolve-office-difference:${auth.userId}`, { windowMs: 60_000, max: 60 })
    if (!rl.ok) throw new EdgeFunctionError('TOO_MANY_REQUESTS', 'Rate limit exceeded')

    const body = await req.json().catch(() => {
      throw new EdgeFunctionError('INVALID_INPUT', 'Request body must be valid JSON')
    })
    const parsed = inputSchema.safeParse(body)
    if (!parsed.success) throw new EdgeFunctionError('INVALID_INPUT', 'Invalid request body', parsed.error.flatten())

    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
      auth: { persistSession: false },
    })
    await resolveOfficeDifference(admin, parsed.data, { userId: auth.userId, role: auth.role })
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    if (isEdgeFunctionError(e)) return e.toResponse(req)
    console.error('[resolve-office-difference] unexpected', e)
    return errorResponse('INTERNAL', 'Could not mark it done, try again.', undefined, undefined, req)
  }
})

// Edge Function: list-office-differences (NX-0053)
//
// POST {} -> { picks: PickDifferenceItem[], invoices: InvoiceFlagItem[] }
//
// What the office must follow up after picking: imported lines shipped short or
// picked beyond the recorded stock (pick_differences), and invoices changed in
// QuickBooks after picking started (qb_invoice_imports.flagged_change). Open items,
// plus those done in the last 30 days. Admin and Manager only; both tables stay
// service-role only.

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.103.0'
import { requireAuth, type UserRole } from '../_shared/auth.ts'
import { EdgeFunctionError, errorResponse, isEdgeFunctionError } from '../_shared/errors.ts'
import { corsHeadersFor } from '../_shared/cors.ts'
import { checkRateLimit } from '../_shared/rateLimit.ts'
import { requireModule } from '../_shared/modules.ts'
import { listOfficeDifferences } from '../_shared/officeDifferences.ts'

const ALLOWED: ReadonlyArray<UserRole> = ['Admin', 'Manager']

serve(async (req: Request) => {
  const corsHeaders = corsHeadersFor(req)
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    requireModule('inventory_dispatch')
    const auth = await requireAuth(req, { allowedRoles: ALLOWED })
    const rl = await checkRateLimit(`list-office-differences:${auth.userId}`, { windowMs: 60_000, max: 120 })
    if (!rl.ok) throw new EdgeFunctionError('TOO_MANY_REQUESTS', 'Rate limit exceeded')

    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
      auth: { persistSession: false },
    })
    const payload = await listOfficeDifferences(admin)
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    if (isEdgeFunctionError(e)) return e.toResponse(req)
    console.error('[list-office-differences] unexpected', e)
    return errorResponse('INTERNAL', 'Could not load the differences, try again.', undefined, undefined, req)
  }
})

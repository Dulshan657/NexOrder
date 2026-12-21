// complete-putaway Edge Function
//
// The second half of a two-stage putaway (mig 00080). decide-putaway with
// `assign_only` decides WHERE a line should go and moves nothing; this function
// runs when someone has physically carried it there, and it is the call that
// actually moves the stock — inside wie_complete_putaway_tx, so a failed
// transfer rolls the completion back and a task can never read as placed
// without a matching ledger leg.
//
// Scans are OPTIONAL here and enforced by the UI, exactly as record-pick does:
// this function deploys BEFORE the Walk view that sends scans, and the desk's
// one-step "Place now" path never scans. Evidence that IS supplied and does not
// match is always refused; no evidence is recorded as scan_verified:false so the
// two can be told apart later. Making scans mandatory server-side is then a
// one-line change, taken from real numbers rather than optimism.
//
// The scanned bin is AUTHORITATIVE. If the walker scanned a bay, that is where
// the stock went, whatever the client believed — so the code is resolved here
// and the client's actual_location_id is only cross-checked, never trusted over
// the scan.
//
// Since NX-0006 (mig 00135) a SUGGESTED task completes directly — the home bin
// is the plan, so nobody has to assign it first — and the request may also:
//   * name several loose tasks of one product (`task_ids`), pooled oldest first;
//   * give an `override_reason`, REQUIRED when a suggested task goes elsewhere
//     (but only once the home rule below has passed);
//   * flag a short count (`short`), leaving the remainder for a manager;
//   * ask to make the bin the product's home (`make_home`), only if it has none.
// The rules live in _shared/putawayCompletion.ts; ASSIGNED tasks behave exactly
// as before, so the pre-NX-0006 Walk view keeps working.
//
// Since NX-0032 (mig 00142) the home bin is a rule, not a hint: a bin that is
// not the product's home is refused with CONFLICT while the home has room, and
// that is asked BEFORE the reason above, so the floor is not first sent to say
// why it went elsewhere only to be refused for going there. No role, reason or
// flag lifts it; wie_complete_putaway_many_tx asks again under its row lock.
//
// Since NX-0033 `make_home` is for a Manager or Admin only, and only for a bin a
// home can be:
//   * the role is checked FIRST, before any task is read, so a Warehouse user
//     learns nothing about the task or the product and a forged request is
//     stopped at the door (MAKE_HOME_FORBIDDEN, FORBIDDEN);
//   * the bin must pass the same test the Walk's chooser applies
//     (home-bin-choices, loadHomeChoiceRefusal): usable by putaway, with room,
//     and not another product's home. The lines being completed do not count
//     against the bin's room: their own promise to it is given back (mig 00144).
//     A bin that fails is CONFLICT, so a hand-made request cannot pick a bin the
//     chooser would not have offered;
//   * a held (quarantined) line cannot make a home at all (I1): its stock may
//     only go to a hold bin, and a hold bin is never a home. A line is held when
//     the bin it is headed for (assigned, else suggested) is in a hold zone
//     (_shared/holdBins.ts). CONFLICT MAKE_HOME_HELD, whatever bin was scanned.
// The home itself is still set inside wie_complete_putaway_many_tx, in the same
// transaction as the move, so a failed move leaves no home behind.

// deno-lint-ignore-file no-explicit-any
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.103.0'
import { z } from 'https://esm.sh/zod@3.23.8'
import { requireAuth, type UserRole } from '../_shared/auth.ts'
import { EdgeFunctionError, errorResponse, isEdgeFunctionError } from '../_shared/errors.ts'
import { logAuditEvent } from '../_shared/audit.ts'
import { corsHeadersFor } from '../_shared/cors.ts'
import { checkRateLimit } from '../_shared/rateLimit.ts'
import { checkPutawayScan } from '../_shared/putawayScanCheck.ts'
import { normalizeScan } from '../_shared/scanNormalize.ts'
import { requireModule } from '../_shared/modules.ts'
import { homeBlockAskedEarly, refuseIfHomeBlocked } from '../_shared/putawayHomeBlock.ts'
import { loadHomeChoiceRefusal } from '../_shared/homeBinHealthLoad.ts'
import { loadIgnoreCapacity } from '../_shared/putawaySettings.ts'
import {
  MAKE_HOME_FORBIDDEN,
  OVERRIDE_REASONS,
  allocateAcrossTasks,
  canSetHome,
  decidePutawayCompletion,
  heldLineHomeRefusal,
} from '../_shared/putawayCompletion.ts'
import { anyLineHeld } from '../_shared/holdBins.ts'

const ALLOWED: ReadonlyArray<UserRole> = ['Admin', 'Manager', 'Warehouse']
const MAX_POOLED_TASKS = 50

const inputSchema = z.object({
  /** One task. Either this or task_ids. */
  recommendation_id: z.number().int().positive().optional(),
  /** Several loose tasks of ONE product, completed together (NX-0006). */
  task_ids: z.array(z.number().int().positive()).min(1).max(MAX_POOLED_TASKS).optional(),
  override_reason: z.enum(OVERRIDE_REASONS).nullish(),
  short: z.boolean().optional(),
  make_home: z.boolean().optional(),
  /** Where it was actually put. Optional when a bin scan names it. */
  actual_location_id: z.number().int().positive().optional(),
  /** Partial placement. Omitted = the whole assigned quantity. */
  quantity: z.number().positive().optional(),
  /** Cross a rack level's role gate (mig 00072) deliberately; always audited. */
  role_override: z.boolean().optional(),
  scan: z
    .object({
      locationCode: z.string().max(200).optional(),
      productCode: z.string().max(200).optional(),
      handlingUnitCode: z.string().max(200).optional(),
    })
    .optional(),
}).refine((d) => d.actual_location_id !== undefined || Boolean(d.scan?.locationCode), {
  message: 'either actual_location_id or a scanned location code is required',
}).refine((d) => (d.recommendation_id !== undefined) !== (d.task_ids !== undefined), {
  message: 'give either recommendation_id or task_ids',
})

const PG_ERROR_CODES: ReadonlyArray<['NOT_FOUND' | 'CONFLICT' | 'INVALID_INPUT', string]> = [
  ['NOT_FOUND', 'NOT_FOUND:'],
  ['CONFLICT', 'CONFLICT:'],
  ['INVALID_INPUT', 'INVALID_QTY:'],
  ['INVALID_INPUT', 'INVALID_INPUT:'],
  ['INVALID_INPUT', 'INVALID_TRANSFER:'],
  ['CONFLICT', 'INSUFFICIENT_STOCK:'],
]

function rpcError(message: string): EdgeFunctionError {
  for (const [code, prefix] of PG_ERROR_CODES) {
    if (message.includes(prefix)) {
      return new EdgeFunctionError(code, message.slice(message.indexOf(prefix) + prefix.length).trim())
    }
  }
  return new EdgeFunctionError('INTERNAL', `putaway completion failed: ${message}`)
}

serve(async (req: Request) => {
  const corsHeaders = corsHeadersFor(req)
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    requireModule('inventory_dispatch')
    const auth = await requireAuth(req, { allowedRoles: ALLOWED })
    const rl = await checkRateLimit(`complete-putaway:${auth.userId}`, { windowMs: 60_000, max: 120 })
    if (!rl.ok) throw new EdgeFunctionError('TOO_MANY_REQUESTS', 'Rate limit exceeded')

    const body = await req.json().catch(() => {
      throw new EdgeFunctionError('INVALID_INPUT', 'Request body must be valid JSON')
    })
    const parsed = inputSchema.safeParse(body)
    if (!parsed.success) throw new EdgeFunctionError('INVALID_INPUT', 'Invalid request body', parsed.error.flatten())
    const {
      recommendation_id, task_ids, actual_location_id, quantity, role_override, scan,
      override_reason, short, make_home,
    } = parsed.data
    const ids = task_ids ?? [recommendation_id!]

    // NX-0033 (G5): only a Manager or Admin gives a product a home. Asked before
    // any task is read, so the answer cannot depend on what the task is.
    if (make_home && !canSetHome(auth.role)) {
      throw new EdgeFunctionError('FORBIDDEN', MAKE_HOME_FORBIDDEN)
    }

    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
      auth: { persistSession: false },
    })

    const { data: recRows, error: rErr } = await admin.from('wie_putaway_recommendations')
      .select('*').in('id', ids)
    const recs = (recRows ?? []) as any[]
    if (rErr || recs.length !== new Set(ids).size) {
      throw new EdgeFunctionError('NOT_FOUND', `Putaway task ${ids.join(', ')} not found`)
    }
    // The oldest task leads: its bin, plate and product are what the scan is
    // checked against. Pooling refuses mixed products and plates below.
    const ordered = [...recs].sort((a, b) =>
      String(a.created_at).localeCompare(String(b.created_at)) || a.id - b.id)
    const rec = ordered[0]
    for (const r of ordered) {
      if (r.status !== 'suggested' && r.status !== 'assigned') {
        throw new EdgeFunctionError(
          'CONFLICT', `This task was already ${r.status} — someone else may have placed it`)
      }
      if (r.warehouse_id !== rec.warehouse_id) {
        throw new EdgeFunctionError('INVALID_INPUT', 'These tasks are in different warehouses')
      }
    }

    const warehouseId = (rec as any).warehouse_id as number
    if (auth.role === 'Warehouse' && auth.profile.home_warehouse_id !== warehouseId) {
      throw new EdgeFunctionError('FORBIDDEN', 'You can only put away stock at your own warehouse')
    }

    // ── A held line never makes a home (NX-0033 I1) ──────────────────────────
    // Before the scan is resolved, so the answer does not depend on which bin
    // was scanned: held stock goes to a hold bin, and no hold bin is a home.
    if (make_home) {
      let anyHeld: boolean
      try {
        anyHeld = await anyLineHeld(admin, ordered)
      } catch (e) {
        console.error('[complete-putaway] hold check failed', e)
        throw new EdgeFunctionError('INTERNAL', 'Could not check that location, try again.')
      }
      const held = heldLineHomeRefusal({ makeHome: true, anyHeld })
      if (held) throw new EdgeFunctionError(held.code, held.message)
    }

    // ── Resolve where it actually went ───────────────────────────────────────
    // locations.code is globally unique (mig 00027), so a scanned code names
    // exactly one bin and no warehouse scoping is needed to resolve it — only
    // to validate it, below.
    let actualId = actual_location_id ?? null
    const scannedBin = normalizeScan(scan?.locationCode ?? '')
    if (scannedBin) {
      const { data: byCode } = await admin.from('locations')
        .select('id, code').ilike('code', scannedBin).maybeSingle()
      if (!byCode) {
        throw new EdgeFunctionError('NOT_FOUND', `No location has the code ${scannedBin}`)
      }
      if (actualId != null && actualId !== (byCode as any).id) {
        throw new EdgeFunctionError(
          'INVALID_INPUT',
          'The scanned location and the selected location disagree — rescan the location label',
        )
      }
      actualId = (byCode as any).id
    }
    if (actualId == null) throw new EdgeFunctionError('INVALID_INPUT', 'No location given')

    const { data: binRow, error: binErr } = await admin.from('locations')
      .select('id, is_active, code, level_role').eq('id', actualId).single()
    if (binErr || !binRow) throw new EdgeFunctionError('NOT_FOUND', `Location ${actualId} not found`)
    if (!(binRow as any).is_active) {
      throw new EdgeFunctionError('CONFLICT', 'That location is no longer active — choose another')
    }
    const { data: root, error: rootErr } = await admin.rpc('inv_root_warehouse', { p_location_id: actualId })
    if (rootErr) throw new EdgeFunctionError('INTERNAL', `warehouse resolution failed: ${rootErr.message}`)
    if (root !== warehouseId) {
      throw new EdgeFunctionError('INVALID_INPUT', 'That location is not inside this warehouse')
    }

    // ── Validate the scan evidence ───────────────────────────────────────────
    const productId = (rec as any).product_id as number
    const [{ data: productRow }, { data: huRow }, { data: assignedRow }] = await Promise.all([
      admin.from('products').select('id, sku, name, barcode').eq('id', productId).maybeSingle(),
      (rec as any).handling_unit_id
        ? admin.from('handling_units').select('id, code, status')
            .eq('id', (rec as any).handling_unit_id).maybeSingle()
        : Promise.resolve({ data: null }),
      // Where the operator was sent: the desk's bin on the two-stage path,
      // otherwise the suggestion itself (NX-0006).
      admin.from('locations').select('code').eq(
        'id',
        (rec as any).status === 'assigned'
          ? (rec as any).assigned_location_id
          : (rec as any).recommended_location_id,
      ).maybeSingle(),
    ])
    if (!productRow) throw new EdgeFunctionError('NOT_FOUND', `Product ${productId} not found`)

    const remaining = ordered.reduce((sum, r) => sum + Number(r.quantity), 0)
    const placedQty = quantity ?? remaining

    // ── The home bin comes first (NX-0032, mig 00142) ────────────────────────
    // Asked before decidePutawayCompletion so the floor reads the home message
    // and is not first sent to say why it went to a different bin. Nothing lifts
    // it. The oldest task stands for the pool: they are one product in one
    // warehouse, and wie_complete_putaway_many_tx re-checks every line anyway.
    // NX-0059: except when a home is being made for a product with none; see
    // homeBlockAskedEarly. Then it is asked below if no home is made after all.
    let existingHomeLocationId: number | null = null
    if (make_home) {
      const { data: homeRow, error: homeErr } = await admin.from('product_home_bins')
        .select('bin_id').eq('product_id', productId).eq('warehouse_id', warehouseId)
        .eq('purpose', 'primary').maybeSingle()
      if (homeErr) {
        console.error('[complete-putaway] home read failed', homeErr)
        throw new EdgeFunctionError('INTERNAL', 'Could not check that location, try again.')
      }
      existingHomeLocationId = (homeRow as any)?.bin_id ?? null
    }
    const askedEarly = homeBlockAskedEarly({ makeHome: make_home === true, existingHomeLocationId })
    if (askedEarly) await refuseIfHomeBlocked(admin, ordered[0].id, actualId)

    // ── Pool and decide (NX-0006) ────────────────────────────────────────────
    const pooled = allocateAcrossTasks(
      ordered.map((r) => ({
        id: r.id, productId: r.product_id, huId: r.handling_unit_id ?? null,
        quantity: Number(r.quantity), createdAt: String(r.created_at),
      })),
      placedQty,
    )
    if (pooled.ok === false) throw new EdgeFunctionError(pooled.code, pooled.message)

    const placedById = new Map(pooled.allocations.map((a) => [a.id, a.quantity]))
    let homeDecisionMade = false
    let setHome = false
    let anyElsewhere = false
    for (const r of ordered) {
      const qty = placedById.get(r.id) ?? 0
      if (qty <= 0) continue
      const decision = decidePutawayCompletion({
        task: {
          status: r.status,
          quantity: Number(r.quantity),
          suggestedLocationId: r.recommended_location_id ?? null,
          assignedLocationId: r.assigned_location_id ?? null,
        },
        actualLocationId: actualId,
        quantity: qty,
        short,
        overrideReason: override_reason ?? null,
        // Asked once, for the product, not once per pooled task.
        makeHome: make_home && !homeDecisionMade,
        existingHomeLocationId,
        role: auth.role,
      })
      if (decision.ok === false) throw new EdgeFunctionError(decision.code, decision.message)
      homeDecisionMade = true
      setHome = setHome || decision.setHome
      anyElsewhere = anyElsewhere || decision.status === 'overridden'
    }

    if (!askedEarly && !setHome) await refuseIfHomeBlocked(admin, ordered[0].id, actualId)

    // ── A home must be a bin a home can be (NX-0033, C6) ─────────────────────
    // The chooser only lists such bins, but a request is not obliged to come from
    // the chooser, and the bin may have filled or been taken as another product's
    // home since it was listed. Before the scan checks, so a bin that cannot be
    // a home is refused whatever else is wrong with the request.
    if (setHome) {
      let homeRefusal: string | null
      try {
        // The lines being completed give back their own promise to the bin, so a
        // bin with room for exactly this stock is not read as full because of it.
        homeRefusal = await loadHomeChoiceRefusal(
          admin, warehouseId, productId, actualId, ordered.map((r) => Number(r.id)),
          { ignoreCapacity: await loadIgnoreCapacity(admin) },
        )
      } catch (e) {
        // The detail goes to the server log; the operator gets a message they can act on.
        console.error('[complete-putaway] home location fitness read failed', e)
        throw new EdgeFunctionError('INTERNAL', 'Could not check that location, try again.')
      }
      if (homeRefusal !== null) {
        throw new EdgeFunctionError('CONFLICT', `${(binRow as any).code} can't be a home location: ${homeRefusal}`)
      }
    }

    const verdict = checkPutawayScan(
      {
        assignedLocationCode: (assignedRow as any)?.code ?? '',
        product: {
          id: (productRow as any).id,
          sku: (productRow as any).sku,
          name: (productRow as any).name,
          barcode: (productRow as any).barcode,
        },
        huCode: (huRow as any)?.code ?? null,
        remainingQty: remaining,
      },
      scan ?? {},
      placedQty,
    )
    if (verdict.ok === false) {
      // CONFLICT, not INVALID_INPUT: the request is well-formed, it just
      // disagrees with the world. The message names what was scanned versus
      // what was expected, because it is read by someone standing at a rack.
      throw new EdgeFunctionError(
        verdict.code === 'INVALID_QTY' ? 'INVALID_INPUT' : 'CONFLICT',
        verdict.message,
      )
    }

    // ── Two checks the pure module cannot make ───────────────────────────────
    // checkPutawayScan compares strings. It cannot know whether a scanned code
    // names anything at all, and it cannot know whether the plate this task
    // points at still holds the goods. Both are the same job record-pick already
    // does (see its UNKNOWN_PLATE / PLATE_MISMATCH block); putaway had neither.

    // 1. A scanned plate that names nothing. Until now this was refused only by
    //    coincidence — because the string differed from the task's own code —
    //    and on a task whose plate row is gone (handling_unit_id is ON DELETE
    //    SET NULL) any invented code was accepted in silence.
    const scannedPlate = normalizeScan(scan?.handlingUnitCode ?? '')
    if (scannedPlate) {
      const { data: scannedHu } = await admin.from('handling_units')
        .select('id').ilike('code', scannedPlate).maybeSingle()
      if (!scannedHu) {
        throw new EdgeFunctionError('CONFLICT', `No pallet or carton with code ${scannedPlate}.`, {
          reason: 'UNKNOWN_PLATE',
        })
      }
    }

    // 2. A task that has outlived its plate. A count, an adjustment or a
    //    transfer at the warehouse ROOT consumes balance rows without naming a
    //    plate — count-bin passes p_handling_unit_id => NULL deliberately, and
    //    inv_adjust_stock then spreads the shrinkage over whatever plates hold
    //    the slot. hu_recompute marks the emptied plate 'empty'; nothing tells
    //    this task. It stayed 'assigned', kept appearing on the walk, and died
    //    deep inside inv_transfer_stock as INSUFFICIENT_STOCK — which the
    //    handler below reports as "reserved for an order", a sentence with no
    //    true reading for this case.
    //
    //    Scoped to the warehouse root because that is where un-placed goods sit
    //    by definition, and it is the source leg the transaction will use. A
    //    plate holding stock only in some bay cannot satisfy a transfer FROM the
    //    root, so a location-agnostic check would pass and still fail later.
    const taskHuId = (huRow as any)?.id ?? null
    if (taskHuId != null) {
      const { count: atRoot } = await admin.from('inventory_balances')
        .select('id', { count: 'exact', head: true })
        .eq('handling_unit_id', taskHuId)
        .eq('product_id', productId)
        .eq('location_id', warehouseId)
        .gt('on_hand', 0)
      if (!atRoot) {
        throw new EdgeFunctionError(
          'CONFLICT',
          `${(huRow as any).code} no longer holds any ${(productRow as any).sku} at the dock — ` +
            `a count, adjustment or transfer has already consumed it. Re-run this line from the ` +
            `putaway queue.`,
          { reason: 'PLATE_CONSUMED' },
        )
      }
    }

    // ── Rack-level role gate (mig 00072) ─────────────────────────────────────
    // Re-checked here and not merely at assign time: a live re-level
    // (mutate-warehouse-location's set_levels) can change a level's role after
    // the desk assigned the task, and the walker may be placing in a bay nobody
    // assigned at all.
    const chosenLevelRole = (binRow as any).level_role as string | null
    let roleOverrideApplied = false
    let allowedRolesForSku: string[] | null = null
    if (chosenLevelRole) {
      const { data: attrs } = await admin.from('product_wms_attributes')
        .select('allowed_level_roles').eq('product_id', productId).maybeSingle()
      const rawRoles = (attrs as any)?.allowed_level_roles
      allowedRolesForSku = Array.isArray(rawRoles) && rawRoles.length > 0 ? rawRoles : null
      const roleAllowed = !allowedRolesForSku || allowedRolesForSku.includes(chosenLevelRole)
      if (!roleAllowed) {
        if (!role_override) {
          // `reason` is a stable marker, not prose: the Walk card keys its
          // "Place anyway" affordance off it rather than sniffing the message,
          // so rewording this sentence can never silently remove the operator's
          // only way past a wedged level.
          throw new EdgeFunctionError(
            'CONFLICT',
            `${(binRow as any).code} is a ${chosenLevelRole} level; ${(productRow as any).sku} is only ` +
              `allowed on ${allowedRolesForSku!.join('/')} levels. Place it elsewhere, or confirm "Place anyway".`,
            { reason: 'level_role_mismatch', binCode: (binRow as any).code, levelRole: chosenLevelRole },
          )
        }
        roleOverrideApplied = true
      }
    }

    // ── Move it ──────────────────────────────────────────────────────────────
    // One transaction for every pooled task and the home bin (mig 00135). A task
    // the count did not reach is sent with qty 0: left alone, or marked short.
    const { data: manyResult, error: txErr } = await admin.rpc('wie_complete_putaway_many_tx', {
      p_allocations: ordered.map((r) => ({ id: r.id, qty: placedById.get(r.id) ?? 0 })),
      p_actual: actualId,
      p_actor: auth.userId,
      p_override_reason: anyElsewhere ? (override_reason ?? null) : null,
      p_short: short === true,
      p_make_home: setHome,
    })
    if (txErr) {
      // The assign→place gap is now minutes or hours rather than milliseconds,
      // so an order can reserve this stock while the pallet is in transit.
      // inv_transfer_stock moves AVAILABLE stock only, so say that plainly
      // instead of leaking a raw RPC string at someone holding a pallet.
      if (txErr.message.includes('INSUFFICIENT_STOCK:')) {
        throw new EdgeFunctionError(
          'CONFLICT',
          `Not enough free stock left at the dock for this task — some of it has been ` +
            `reserved for an order or removed since the task was assigned. Re-check the line ` +
            `and place what is there.`,
        )
      }
      throw rpcError(txErr.message)
    }

    interface TxResult {
      placed_id: number | null
      status: string | null
      remainder_id: number | null
      remainder_qty: number
      remainder_status: string | null
      moved: unknown
    }
    const many = manyResult as { results: TxResult[]; home_set: boolean }
    const placedRows = many.results.filter((r) => r.placed_id !== null)
    // The lead result keeps the single-task response shape the Walk view reads.
    const lead = placedRows[0] ?? many.results[0]
    const remainderRows = many.results.filter((r) => r.remainder_id !== null && Number(r.remainder_qty) > 0)
    const placed = {
      placed_id: lead.placed_id ?? rec.id,
      status: lead.status ?? 'short',
      remainder_id: remainderRows[0]?.remainder_id ?? null,
      remainder_qty: remainderRows.reduce((sum, r) => sum + Number(r.remainder_qty), 0),
      remainder_status: remainderRows[0]?.remainder_status ?? null,
      // A single object for one task, as before; a list only when pooled.
      moved: placedRows.length === 1 ? placedRows[0].moved : placedRows.map((r) => r.moved),
    }

    const { data: updated } = await admin.from('wie_putaway_recommendations')
      .select('*').eq('id', placed.placed_id).single()

    await logAuditEvent(admin, {
      actorId: auth.userId, actorRole: auth.role, action: 'update', resource: 'wie_putaway_recommendations',
      resourceId: String(placed.placed_id), after: (updated ?? {}) as Record<string, unknown>,
      metadata: {
        stage: 'complete',
        status: placed.status,
        assigned_location_id: (rec as any).assigned_location_id,
        actual_location_id: actualId,
        placed_elsewhere: verdict.placedElsewhere,
        quantity: placedQty,
        remainder_qty: placed.remainder_qty,
        remainder_status: placed.remainder_status,
        source_recommendation_id: rec.id,
        task_ids: ordered.map((r) => r.id),
        task_status_before: rec.status,
        suggested_location_id: rec.recommended_location_id,
        override_reason: anyElsewhere ? (override_reason ?? null) : null,
        short: short === true,
        make_home_requested: make_home === true,
        home_set: many.home_set,
        moved: placed.moved,
        // Recorded on the audit event rather than the task row, for the same
        // reason record-pick does it: it avoids widening a signature every time
        // a new kind of evidence is captured (the mig 00037 overload trap).
        scan_verified: verdict.verified,
        scanned_location: scan?.locationCode ?? null,
        scanned_product: scan?.productCode ?? null,
        scanned_plate: scan?.handlingUnitCode ?? null,
        ...(roleOverrideApplied ? {
          role_override: true,
          sku: (productRow as any).sku,
          chosen_level_role: chosenLevelRole,
          allowed_level_roles: allowedRolesForSku,
        } : {}),
      },
    })

    // Stock has just ARRIVED somewhere in this warehouse, which is the other way
    // a replenishment becomes possible — and the only way the "slot is short but
    // there was nothing to pull" case ever resolves. A pick-only detector can
    // never see it: that state is entered by a putaway, not a pick, so without
    // this hook it stays stuck until a human presses a button.
    //
    // Advisory and hard-wrapped, like the receiving-side putaway trigger: the
    // pallet is already in the bay, and nothing downstream may undo that.
    try {
      await admin.rpc('wie_replen_detect', {
        p_warehouse_id: warehouseId,
        p_product_id: productId,
        p_actor: auth.userId,
        p_dry_run: false,
      })
    } catch { /* advisory */ }

    return new Response(JSON.stringify({
      ok: true,
      status: placed.status,
      placedElsewhere: verdict.placedElsewhere,
      scanVerified: verdict.verified,
      actualLocationId: actualId,
      actualLocationCode: (binRow as any).code,
      moved: placed.moved,
      remainder_id: placed.remainder_id,
      remainder_qty: placed.remainder_qty,
      remainder_status: placed.remainder_status,
      homeSet: many.home_set,
      recommendation: updated,
    }), {
      status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    if (isEdgeFunctionError(e)) return e.toResponse(req)
    return errorResponse('INTERNAL', e instanceof Error ? e.message : 'Unknown error', undefined, undefined, req)
  }
})

-- =============================================================================
-- "Give it a home" offers rack levels, and a same-brand shared home (NX-0059)
-- Migration: 00153_home_candidates_rack_levels.sql
-- =============================================================================
-- 1. wie_home_bin_candidate_facts (00143, 00144) read only kind BIN. Rack
--    levels are made kind SHELF by the rack-level conversion (00072, 00081,
--    00085), so on a racked warehouse "Give it a home" offered only floor
--    bins and refused every rack level. It now reads BIN and SHELF, as
--    putaway's own candidates do (wie_putaway_candidates: kind <> 'RACK' on
--    placed locations). Two columns are added: the product's brand and the
--    brands of the other products homed at the bin (same order as
--    other_home_skus), so homeChoiceRefusal can apply the NX-0049 same-brand
--    sharing rule. The 00144 body is otherwise verbatim. A new OUT column
--    changes the return type, so the function is dropped and created; it
--    keeps ONE overload and its service_role-only grants.
--
-- 2. wie_complete_putaway_many_tx (00142 body): with p_make_home the home is
--    saved before the home rule and the location rule run, so a product can
--    be homed at a location that is already home to products of its own
--    non-blank brand. Another or a blank brand's home is refused first, with
--    the home rule's words. Without p_make_home nothing changes.
--
-- Idempotent: re-running converges.
-- =============================================================================

BEGIN;

-- ── 1. Candidate facts: rack levels and brands ──────────────────────────────
DROP FUNCTION IF EXISTS public.wie_home_bin_candidate_facts(INT,INT,INT,BIGINT[]);

CREATE FUNCTION public.wie_home_bin_candidate_facts(
    p_warehouse_id    INT,
    p_product_id      INT,
    p_bin_id          INT      DEFAULT NULL,
    p_exclude_rec_ids BIGINT[] DEFAULT NULL
)
RETURNS TABLE(
    product_id               INT,
    sku                      TEXT,
    bin_id                   INT,
    bin_code                 TEXT,
    bin_warehouse_id         INT,
    is_active                BOOLEAN,
    is_hold                  BOOLEAN,
    level_role               TEXT,
    is_pick_zone             BOOLEAN,
    level_hu_types           TEXT[],
    allowed_level_roles      TEXT[],
    in_active_layout         BOOLEAN,
    has_dock_route           BOOLEAN,
    zone_allowed_categories  JSONB,
    category                 TEXT,
    capacity_slots           NUMERIC,
    used_slots               NUMERIC,
    pending_slots            NUMERIC,
    size_factor              NUMERIC,
    max_qty                  NUMERIC,
    on_hand_at_home          NUMERIC,
    pending_qty              NUMERIC,
    bin_name                 TEXT,
    other_home_skus          TEXT[],
    brand                    TEXT,
    other_home_brands        TEXT[]
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    WITH pend_ex AS (
        -- v_bin_pending_putaway (00123) over the open lines that are not
        -- excluded. Empty unless lines were named.
        SELECT t.location_id, SUM(t.slots) AS pending_slots
        FROM (
            SELECT COALESCE(r.assigned_location_id, r.recommended_location_id) AS location_id,
                   COUNT(DISTINCT r.handling_unit_id)::NUMERIC                 AS slots
            FROM public.wie_putaway_recommendations r
            JOIN public.handling_units h
              ON h.id = r.handling_unit_id
            JOIN public.locations l
              ON l.id = COALESCE(r.assigned_location_id, r.recommended_location_id)
            WHERE p_exclude_rec_ids IS NOT NULL
              AND r.id <> ALL (p_exclude_rec_ids)
              AND r.status IN ('suggested', 'assigned')
              AND l.slot_kind = 'pallet'
            GROUP BY 1

            UNION ALL

            SELECT COALESCE(r.assigned_location_id, r.recommended_location_id) AS location_id,
                   SUM(r.quantity * COALESCE(pr2.size_factor, 1))              AS slots
            FROM public.wie_putaway_recommendations r
            JOIN public.products  pr2 ON pr2.id = r.product_id
            JOIN public.locations l
              ON l.id = COALESCE(r.assigned_location_id, r.recommended_location_id)
            LEFT JOIN public.handling_units h ON h.id = r.handling_unit_id
            WHERE p_exclude_rec_ids IS NOT NULL
              AND r.id <> ALL (p_exclude_rec_ids)
              AND r.status IN ('suggested', 'assigned')
              AND NOT (h.id IS NOT NULL AND COALESCE(l.slot_kind, '') = 'pallet')
            GROUP BY 1
        ) t
        GROUP BY t.location_id
    )
    SELECT
        pr.id,
        pr.sku::TEXT,
        b.id,
        b.code::TEXT,
        bw.id,
        b.is_active,
        COALESCE(zp.is_hold, false),
        b.level_role::TEXT,
        COALESCE(lr.is_active AND lr.is_pick_zone, false),
        CASE WHEN lr.is_active THEN lr.hu_types ELSE ARRAY[]::TEXT[] END,
        COALESCE(wa.allowed_level_roles, ARRAY[]::TEXT[]),
        EXISTS (SELECT 1
                  FROM public.layout_placements pl
                 WHERE pl.layout_id = w.active_layout_id
                   AND pl.location_id = b.id),
        EXISTS (SELECT 1
                  FROM public.layout_placements pl
                  JOIN public.layout_travel_distances d
                    ON d.layout_id = pl.layout_id
                   AND d.to_node_id = pl.graph_node_id
                  JOIN public.layout_graph_nodes dn
                    ON dn.id = d.from_node_id
                   AND dn.layout_id = pl.layout_id
                   AND dn.node_type = 'dock'
                 WHERE pl.layout_id = w.active_layout_id
                   AND pl.location_id = b.id),
        zp.allowed_categories,
        pr.category::TEXT,
        b.capacity_slots,
        COALESCE(bf.used_slots, 0),
        CASE WHEN p_exclude_rec_ids IS NULL
             THEN COALESCE(pend.pending_slots, 0)
             ELSE COALESCE(pend_ex.pending_slots, 0)
        END,
        pr.size_factor,
        NULL::NUMERIC,
        COALESCE((SELECT SUM(ib.on_hand)
                    FROM public.inventory_balances ib
                   WHERE ib.product_id = pr.id
                     AND ib.location_id = b.id), 0),
        COALESCE((SELECT SUM(r.quantity)
                    FROM public.wie_putaway_recommendations r
                   WHERE r.product_id = pr.id
                     AND r.status IN ('suggested', 'assigned')
                     AND (p_exclude_rec_ids IS NULL OR r.id <> ALL (p_exclude_rec_ids))
                     AND COALESCE(r.assigned_location_id, r.recommended_location_id)
                         = b.id), 0),
        b.name::TEXT,
        ARRAY(SELECT op.sku::TEXT
                FROM public.product_home_bins oh
                JOIN public.products op ON op.id = oh.product_id
               WHERE oh.bin_id = b.id
                 AND oh.purpose = 'primary'
                 AND oh.product_id <> pr.id
               ORDER BY oh.product_id),
        pr.brand::TEXT,
        ARRAY(SELECT op.brand::TEXT
                FROM public.product_home_bins oh
                JOIN public.products op ON op.id = oh.product_id
               WHERE oh.bin_id = b.id
                 AND oh.purpose = 'primary'
                 AND oh.product_id <> pr.id
               ORDER BY oh.product_id)
    FROM public.locations w
    JOIN public.products pr ON pr.id = p_product_id
    JOIN public.locations b
      -- NX-0059: rack levels are kind SHELF (00072, 00081, 00085).
      ON b.kind IN ('BIN', 'SHELF')
     AND b.materialized_path LIKE w.materialized_path || '/%'
    LEFT JOIN LATERAL (
        SELECT wh.id FROM public.locations wh
         WHERE wh.kind = 'WAREHOUSE'
           AND b.materialized_path LIKE wh.materialized_path || '/%'
         ORDER BY length(wh.materialized_path) DESC
         LIMIT 1
    ) bw ON true
    LEFT JOIN LATERAL (
        SELECT z.zone_profile_id FROM public.locations z
         WHERE z.kind = 'ZONE'
           AND b.materialized_path LIKE z.materialized_path || '/%'
         ORDER BY length(z.materialized_path) DESC
         LIMIT 1
    ) zone ON true
    LEFT JOIN public.zone_profiles zp ON zp.id = zone.zone_profile_id
    LEFT JOIN public.level_roles lr ON lr.key = b.level_role
    LEFT JOIN public.product_wms_attributes wa ON wa.product_id = pr.id
    LEFT JOIN public.v_bin_fill bf ON bf.location_id = b.id
    LEFT JOIN public.v_bin_pending_putaway pend ON pend.location_id = b.id
    LEFT JOIN pend_ex ON pend_ex.location_id = b.id
    WHERE w.id = p_warehouse_id
      AND w.materialized_path IS NOT NULL
      AND (p_bin_id IS NULL OR b.id = p_bin_id)
    ORDER BY b.code, b.id;
$$;

REVOKE ALL ON FUNCTION public.wie_home_bin_candidate_facts(INT,INT,INT,BIGINT[])
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wie_home_bin_candidate_facts(INT,INT,INT,BIGINT[])
    TO service_role;

-- ── 2. Pooled completion: a requested home is saved first ───────────────────
CREATE OR REPLACE FUNCTION public.wie_complete_putaway_many_tx(
    p_allocations     JSONB,
    p_actual          INT,
    p_actor           UUID,
    p_override_reason TEXT    DEFAULT NULL,
    p_short           BOOLEAN DEFAULT false,
    p_make_home       BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_item       JSONB;
    v_id         BIGINT;
    v_qty        NUMERIC;
    v_results    JSONB := '[]'::jsonb;
    v_rec        public.wie_putaway_recommendations%ROWTYPE;
    v_product    INT;
    v_warehouse  INT;
    v_home_set   BOOLEAN := false;
    v_msg        TEXT;
    v_brand      TEXT;
    v_other_sku  TEXT;
    v_bin_code   TEXT;
BEGIN
    IF jsonb_typeof(p_allocations) <> 'array' OR jsonb_array_length(p_allocations) = 0 THEN
        RAISE EXCEPTION 'INVALID_INPUT: no tasks to complete' USING ERRCODE = 'P0001';
    END IF;

    -- NX-0059 (00153): a home asked for is saved FIRST, so the home rule and
    -- the location rule below read the bin as this product's own home, and a
    -- location already home to products of this product's own non-blank brand
    -- can be shared (the NX-0049 rule). Another or a blank brand's home is
    -- refused here, before anything is written. Fills a gap only: ON CONFLICT
    -- leaves an existing home alone, and a home set by someone else a moment
    -- ago wins (the rules below then judge the line as before). The home is the
    -- PRIMARY slot (mig 00082 keys homes by purpose); the arbiter must name all
    -- three columns of product_home_bins_slot_key or Postgres cannot infer it.
    -- Same transaction: a refused or failed move rolls the home back.
    IF p_make_home THEN
        SELECT r.product_id, r.warehouse_id INTO v_product, v_warehouse
        FROM public.wie_putaway_recommendations r
        WHERE r.id = (p_allocations->0->>'id')::BIGINT;
        IF v_product IS NOT NULL THEN
            SELECT brand INTO v_brand FROM public.products WHERE id = v_product;
            SELECT op.sku INTO v_other_sku
            FROM public.product_home_bins oh
            JOIN public.products op ON op.id = oh.product_id
            WHERE oh.bin_id = p_actual
              AND oh.purpose = 'primary'
              AND oh.product_id <> v_product
              AND NOT (length(public.wie_brand_key(v_brand)) > 0
                       AND public.wie_brand_key(op.brand) = public.wie_brand_key(v_brand))
            ORDER BY oh.product_id
            LIMIT 1;
            IF FOUND THEN
                SELECT code INTO v_bin_code FROM public.locations WHERE id = p_actual;
                RAISE EXCEPTION 'CONFLICT: % is the home location of %; choose another location.',
                    v_bin_code, v_other_sku USING ERRCODE = 'P0001';
            END IF;
            INSERT INTO public.product_home_bins (product_id, warehouse_id, bin_id, purpose)
            VALUES (v_product, v_warehouse, p_actual, 'primary')
            ON CONFLICT (product_id, warehouse_id, purpose) DO NOTHING;
            v_home_set := FOUND;
        END IF;
    END IF;

    -- 00142 (NX-0032): the home rule for every line that moves, before any
    -- line is recorded. (wie_complete_putaway_tx checks again per line; this
    -- pass is what keeps a refused pool from writing its shortages first.)
    -- Malformed lines are left to the loop below to reject.
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_allocations) LOOP
        IF (v_item->>'qty')::NUMERIC > 0 THEN
            v_msg := public.wie_home_block((v_item->>'id')::BIGINT, p_actual);
            IF v_msg IS NOT NULL THEN
                RAISE EXCEPTION 'CONFLICT: %', v_msg USING ERRCODE = 'P0001';
            END IF;
        END IF;
    END LOOP;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_allocations) LOOP
        v_id  := (v_item->>'id')::BIGINT;
        v_qty := (v_item->>'qty')::NUMERIC;
        -- 00137 backstop (complete-putaway's allocateAcrossTasks is the gate):
        -- a missing or negative quantity is a malformed call, never a skip.
        IF v_id IS NULL OR v_qty IS NULL OR v_qty < 0 THEN
            RAISE EXCEPTION 'INVALID_INPUT: every task needs an id and a quantity of 0 or more'
                USING ERRCODE = 'P0001';
        END IF;

        SELECT * INTO v_rec FROM public.wie_putaway_recommendations
        WHERE id = v_id FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'NOT_FOUND: putaway task % not found', v_id USING ERRCODE = 'P0001';
        END IF;
        IF v_product IS NULL THEN
            v_product := v_rec.product_id;
            v_warehouse := v_rec.warehouse_id;
        ELSIF v_rec.product_id <> v_product OR v_rec.warehouse_id <> v_warehouse THEN
            RAISE EXCEPTION 'INVALID_INPUT: tasks for different products cannot be completed together'
                USING ERRCODE = 'P0001';
        END IF;
        -- A plated task is one specific pallet; it is never pooled.
        IF jsonb_array_length(p_allocations) > 1 AND v_rec.handling_unit_id IS NOT NULL THEN
            RAISE EXCEPTION 'INVALID_INPUT: a pallet is put away on its own, not pooled with other tasks'
                USING ERRCODE = 'P0001';
        END IF;

        IF v_qty > 0 THEN
            v_results := v_results || public.wie_complete_putaway_tx(
                v_id, p_actual, v_qty, p_actor, p_override_reason, p_short);
        ELSIF p_short THEN
            IF v_rec.status NOT IN ('suggested', 'assigned') THEN
                RAISE EXCEPTION 'CONFLICT: putaway task already %', v_rec.status USING ERRCODE = 'P0001';
            END IF;
            UPDATE public.wie_putaway_recommendations SET status = 'short' WHERE id = v_id;
            v_results := v_results || jsonb_build_object(
                'placed_id', NULL, 'status', NULL, 'remainder_id', v_id,
                'remainder_qty', v_rec.quantity, 'remainder_status', 'short', 'moved', NULL);
        END IF;
    END LOOP;

    RETURN jsonb_build_object('results', v_results, 'home_set', v_home_set);
END;
$$;

REVOKE ALL ON FUNCTION public.wie_complete_putaway_many_tx(JSONB,INT,UUID,TEXT,BOOLEAN,BOOLEAN)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wie_complete_putaway_many_tx(JSONB,INT,UUID,TEXT,BOOLEAN,BOOLEAN)
    TO service_role;

COMMIT;

-- =============================================================================
-- Verify with:
--
--   -- a. ONE overload each, service_role only:
--   SELECT p.oid::regprocedure, p.proacl FROM pg_proc p
--     JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public'
--      AND p.proname IN ('wie_home_bin_candidate_facts', 'wie_complete_putaway_many_tx');
--
--   -- b. Rack levels are read:
--   SELECT bin_code, level_role, other_home_skus, other_home_brands
--     FROM public.wie_home_bin_candidate_facts(<warehouse>, <product>)
--    WHERE bin_code LIKE '%-L1';
--
-- Rollback: roll back the NX-0059 edge functions first (homeBinHealth.ts
--   reads the two new columns; without them every other product's home is
--   refused, as before). Then
--     DROP FUNCTION public.wie_home_bin_candidate_facts(INT,INT,INT,BIGINT[]);
--   (its return type differs, so CREATE OR REPLACE cannot replace it), re-run
--   00144 section 1 with its grants, and re-run 00142 section 4
--   (wie_complete_putaway_many_tx) with its grants.
-- =============================================================================

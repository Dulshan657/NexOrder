-- =============================================================================
-- Accounting export cutover date (NX-0040 revision)
-- Migration: 00149_accounting_export_cutover.sql
-- =============================================================================
-- A tenant's first export would otherwise offer every dispatched order in its
-- history, including those already invoiced by hand (review finding M1). An
-- Admin sets a cutover date; orders dispatched before it are never offered and
-- never claimed.
--
--   app_settings.accounting_export_since   DATE, NULL = no limit. Written by
--                                          mutate-app-settings (Admin only).
--   acct_export_dispatch_day               the Sydney day an order counts as
--                                          dispatched: the first `dispatched`
--                                          entry in status_history, else the first
--                                          `delivered`, else order_date. Mirrors
--                                          exportDay() in _shared/accountingExport/
--                                          eligibility.ts; an unreadable timestamp
--                                          is skipped there and here.
--   acct_export_pending_ids, acct_export_claim
--                                          redefined, signatures UNCHANGED (so no
--                                          second overload): both now honour the
--                                          cutover; the claim answers BEFORE_CUTOVER.
--
-- 00148 is applied and checksummed, so it is not edited. The bodies below are
-- 00148's with the cutover added and nothing else changed.
--
-- app_settings stays USING (true) readable (see CLAUDE.md): a cutover date is
-- not sensitive.
--
-- Rollback: re-run the two function bodies from 00148, then
--   DROP FUNCTION public.acct_export_dispatch_day(JSONB, TIMESTAMPTZ);
--   ALTER TABLE public.app_settings DROP COLUMN accounting_export_since;
-- =============================================================================

BEGIN;

ALTER TABLE public.app_settings
    ADD COLUMN IF NOT EXISTS accounting_export_since DATE;

CREATE OR REPLACE FUNCTION public.acct_export_dispatch_day(p_history JSONB, p_order_date TIMESTAMPTZ)
RETURNS DATE
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    WITH entries AS (
        SELECT e, i
        FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(p_history) = 'array' THEN p_history ELSE '[]'::jsonb END
             ) WITH ORDINALITY AS t(e, i)
        WHERE jsonb_typeof(e) = 'object'
          AND jsonb_typeof(e->'timestamp') = 'string'
          AND (e->>'timestamp') ~ '^\d{4}-\d{2}-\d{2}'
    )
    SELECT (COALESCE(
        (SELECT (e->>'timestamp')::timestamptz FROM entries WHERE e->>'status' = 'dispatched' ORDER BY i LIMIT 1),
        (SELECT (e->>'timestamp')::timestamptz FROM entries WHERE e->>'status' = 'delivered' ORDER BY i LIMIT 1),
        p_order_date
    ) AT TIME ZONE 'Australia/Sydney')::date;
$$;

REVOKE ALL ON FUNCTION public.acct_export_dispatch_day(JSONB, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acct_export_dispatch_day(JSONB, TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION public.acct_export_claim(
    p_orders     JSONB,
    p_csv        TEXT,
    p_row_count  INT,
    p_actor      UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_ids      TEXT[];
    v_order    RECORD;
    v_number   INT;
    v_batch_id BIGINT;
    v_since    DATE;
BEGIN
    IF p_orders IS NULL OR jsonb_typeof(p_orders) <> 'array' OR jsonb_array_length(p_orders) = 0 THEN
        RETURN jsonb_build_object('ok', false, 'code', 'NO_ORDERS');
    END IF;
    IF p_row_count IS NULL OR p_row_count <= 0 OR p_csv IS NULL OR p_csv = '' THEN
        RETURN jsonb_build_object('ok', false, 'code', 'NO_ROWS');
    END IF;

    SELECT array_agg(DISTINCT e->>'order_id') INTO v_ids
    FROM jsonb_array_elements(p_orders) e;

    IF array_length(v_ids, 1) <> jsonb_array_length(p_orders) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'DUPLICATE_ORDER');
    END IF;

    -- Serialise claims, so batch numbers stay gapless and a racing claim sees
    -- the first one's members instead of tripping the unique index.
    PERFORM pg_advisory_xact_lock(hashtext('accounting_export_claim'));

    SELECT accounting_export_since INTO v_since FROM public.app_settings WHERE id = 1;

    FOR v_order IN
        SELECT id FROM unnest(v_ids) AS u(id)
        WHERE NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.id = u.id)
    LOOP
        RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'order_id', v_order.id);
    END LOOP;

    FOR v_order IN
        SELECT o.id, o.status, o.qb_invoice_number, o.status_history, o.order_date
        FROM public.orders o
        WHERE o.id = ANY (v_ids)
        ORDER BY o.id
        FOR UPDATE
    LOOP
        IF v_order.status NOT IN ('dispatched', 'delivered') THEN
            RETURN jsonb_build_object('ok', false, 'code', 'NOT_DISPATCHED', 'order_id', v_order.id);
        END IF;
        IF v_order.qb_invoice_number IS NOT NULL AND v_order.qb_invoice_number <> '' THEN
            RETURN jsonb_build_object('ok', false, 'code', 'QB_IMPORTED', 'order_id', v_order.id);
        END IF;
        IF v_since IS NOT NULL
           AND public.acct_export_dispatch_day(v_order.status_history, v_order.order_date) < v_since THEN
            RETURN jsonb_build_object('ok', false, 'code', 'BEFORE_CUTOVER', 'order_id', v_order.id);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM public.pick_progress p WHERE p.order_id = v_order.id)
           AND (
               EXISTS (SELECT 1 FROM public.pick_differences d WHERE d.order_id = v_order.id)
               OR NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id = v_order.id)
           ) THEN
            RETURN jsonb_build_object('ok', false, 'code', 'NOTHING_TO_BILL', 'order_id', v_order.id);
        END IF;
        IF EXISTS (
            SELECT 1 FROM public.accounting_export_orders m
            WHERE m.order_id = v_order.id AND m.released_at IS NULL
        ) THEN
            RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_EXPORTED', 'order_id', v_order.id);
        END IF;
    END LOOP;

    SELECT COALESCE(max(batch_number), 0) + 1 INTO v_number
    FROM public.accounting_export_batches;

    INSERT INTO public.accounting_export_batches (batch_number, created_by, csv, order_count, row_count)
    VALUES (v_number, p_actor, p_csv, array_length(v_ids, 1), p_row_count)
    RETURNING id INTO v_batch_id;

    INSERT INTO public.accounting_export_orders (batch_id, order_id, fingerprint)
    SELECT v_batch_id, e->>'order_id', COALESCE(e->>'fingerprint', '')
    FROM jsonb_array_elements(p_orders) e;

    RETURN jsonb_build_object('ok', true, 'batch_id', v_batch_id, 'batch_number', v_number);
END;
$$;

REVOKE ALL ON FUNCTION public.acct_export_claim(JSONB, TEXT, INT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acct_export_claim(JSONB, TEXT, INT, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.acct_export_pending_ids(p_limit INT)
RETURNS TABLE (order_id TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT o.id
    FROM public.orders o
    WHERE o.status IN ('dispatched', 'delivered')
      AND (o.qb_invoice_number IS NULL OR o.qb_invoice_number = '')
      AND (
          (SELECT s.accounting_export_since FROM public.app_settings s WHERE s.id = 1) IS NULL
          OR public.acct_export_dispatch_day(o.status_history, o.order_date)
             >= (SELECT s.accounting_export_since FROM public.app_settings s WHERE s.id = 1)
      )
      AND NOT EXISTS (
          SELECT 1 FROM public.accounting_export_orders m
          WHERE m.order_id = o.id AND m.released_at IS NULL
      )
      AND (
          EXISTS (SELECT 1 FROM public.pick_progress p WHERE p.order_id = o.id)
          OR (
              NOT EXISTS (SELECT 1 FROM public.pick_differences d WHERE d.order_id = o.id)
              AND EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id = o.id)
          )
      )
    ORDER BY o.order_date DESC, o.id DESC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 500), 2000));
$$;

REVOKE ALL ON FUNCTION public.acct_export_pending_ids(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acct_export_pending_ids(INT) TO service_role;

COMMIT;

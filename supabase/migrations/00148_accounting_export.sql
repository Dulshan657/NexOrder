-- =============================================================================
-- Accounting export of dispatched orders (NX-0040)
-- Migration: 00148_accounting_export.sql
-- =============================================================================
-- An Admin or Manager downloads one CSV of dispatched orders, one row per
-- shipped line, for a Xero/MYOB sales-invoice import. Exported orders are
-- recorded in a numbered batch so they cannot be billed twice.
--
--   products.tax_code            'GST' | 'GST Free'. Prices are ex-GST; the
--                                accounting system applies tax from this code.
--                                Every existing product starts as 'GST' (owner
--                                decision 2026-11-17): over-charging tax is the
--                                visible mistake, under-charging the silent one.
--   accounting_export_batches    one row per download. The CSV is STORED, so a
--                                re-download is byte-identical even after a price
--                                or a pick changes.
--   accounting_export_orders     which orders a batch holds, with the billing
--                                fingerprint taken at export (_shared/
--                                accountingExport/eligibility.ts). The screen
--                                compares it to today's to say "changed since export".
--   acct_export_claim            batch + members in one transaction.
--   acct_export_release          an Admin returns a batch's orders to the queue.
--
-- ONE ORDER, ONE OPEN BATCH. uq_accounting_export_orders_open is the guarantee;
-- the claim's advisory lock only turns the second of two simultaneous claims
-- into a clean ALREADY_EXPORTED verdict instead of a unique violation.
-- released_at is copied onto the member rows because a partial index cannot
-- read another table.
--
-- ELIGIBILITY IS RE-ASSERTED HERE, under FOR UPDATE on the orders. The rules
-- mirror isExportEligible: dispatched or delivered, not imported from
-- QuickBooks (qb_invoice_number, 00139 — it is already in the accounting system),
-- in no open batch, and something to bill: a pick_progress row, or — on an order
-- never picked in NexOrder (no pick_progress and no pick_differences row) — any
-- order line, which then bills its ordered quantity (brief revision 2026-11-17).
--
-- BATCH NUMBERS HAVE NO GAPS. They are max+1 under the advisory lock, not a
-- sequence, because a sequence skips a number on every rolled-back claim and a
-- bookkeeper reads a gap as a missing file.
--
-- LOCKED. Service role only: REVOKE ALL from PUBLIC/anon/authenticated (TRUNCATE
-- included) and no policies. The accounting-export Edge Function is the only
-- reader and writer. config/lockedTables.mjs carries both tables.
--
-- Rollback (nothing else references these objects):
--   DROP FUNCTION public.acct_export_pending_ids(INT);
--   DROP FUNCTION public.acct_export_release(BIGINT, UUID, TEXT);
--   DROP FUNCTION public.acct_export_claim(JSONB, TEXT, INT, UUID);
--   DROP TABLE public.accounting_export_orders;
--   DROP TABLE public.accounting_export_batches;
--   ALTER TABLE public.products DROP COLUMN tax_code;
-- =============================================================================

BEGIN;

ALTER TABLE public.products
    ADD COLUMN IF NOT EXISTS tax_code TEXT NOT NULL DEFAULT 'GST'
        CONSTRAINT products_tax_code_check CHECK (tax_code IN ('GST', 'GST Free'));

CREATE TABLE IF NOT EXISTS public.accounting_export_batches (
    id              BIGSERIAL       PRIMARY KEY,
    batch_number    INT             NOT NULL UNIQUE CHECK (batch_number > 0),
    created_by      UUID            NOT NULL REFERENCES public.profiles(id),
    created_at      TIMESTAMPTZ     NOT NULL DEFAULT now(),
    csv             TEXT            NOT NULL,
    order_count     INT             NOT NULL CHECK (order_count > 0),
    row_count       INT             NOT NULL CHECK (row_count > 0),
    released_at     TIMESTAMPTZ,
    released_by     UUID            REFERENCES public.profiles(id),
    release_reason  TEXT,
    CONSTRAINT chk_accounting_export_release_complete CHECK (
        (released_at IS NULL AND released_by IS NULL AND release_reason IS NULL)
        OR (released_at IS NOT NULL AND released_by IS NOT NULL AND length(trim(release_reason)) > 0)
    )
);

CREATE TABLE IF NOT EXISTS public.accounting_export_orders (
    batch_id        BIGINT          NOT NULL REFERENCES public.accounting_export_batches(id),
    order_id        TEXT            NOT NULL REFERENCES public.orders(id),
    fingerprint     TEXT            NOT NULL,
    released_at     TIMESTAMPTZ,
    PRIMARY KEY (batch_id, order_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_accounting_export_orders_open
    ON public.accounting_export_orders (order_id)
    WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_accounting_export_orders_order
    ON public.accounting_export_orders (order_id);

ALTER TABLE public.accounting_export_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accounting_export_orders ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.accounting_export_batches FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.accounting_export_orders FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.accounting_export_batches_id_seq FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.accounting_export_batches TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.accounting_export_orders TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.accounting_export_batches_id_seq TO service_role;

-- -----------------------------------------------------------------------------
-- acct_export_claim
--   p_orders     [{ "order_id": "...", "fingerprint": "..." }, ...]
--   p_csv        the file, built by the Edge Function from _shared/accountingExport
--   p_row_count  how many lines it holds
-- Returns { ok: true, batch_id, batch_number } or { ok: false, code, order_id }.
-- A refusal writes nothing.
-- -----------------------------------------------------------------------------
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

    FOR v_order IN
        SELECT id FROM unnest(v_ids) AS u(id)
        WHERE NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.id = u.id)
    LOOP
        RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'order_id', v_order.id);
    END LOOP;

    FOR v_order IN
        SELECT o.id, o.status, o.qb_invoice_number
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

-- -----------------------------------------------------------------------------
-- acct_export_release
-- Returns { ok: true, batch_number, order_ids } or { ok: false, code }.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.acct_export_release(
    p_batch_id  BIGINT,
    p_actor     UUID,
    p_reason    TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_batch  RECORD;
    v_now    TIMESTAMPTZ := now();
    v_ids    TEXT[];
BEGIN
    IF p_reason IS NULL OR length(trim(p_reason)) = 0 THEN
        RETURN jsonb_build_object('ok', false, 'code', 'REASON_REQUIRED');
    END IF;

    SELECT id, batch_number, released_at INTO v_batch
    FROM public.accounting_export_batches
    WHERE id = p_batch_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
    END IF;
    IF v_batch.released_at IS NOT NULL THEN
        RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_RELEASED');
    END IF;

    UPDATE public.accounting_export_batches
    SET released_at = v_now, released_by = p_actor, release_reason = trim(p_reason)
    WHERE id = p_batch_id;

    UPDATE public.accounting_export_orders
    SET released_at = v_now
    WHERE batch_id = p_batch_id;

    SELECT array_agg(order_id ORDER BY order_id) INTO v_ids
    FROM public.accounting_export_orders
    WHERE batch_id = p_batch_id;

    RETURN jsonb_build_object(
        'ok', true,
        'batch_number', v_batch.batch_number,
        'order_ids', to_jsonb(COALESCE(v_ids, ARRAY[]::TEXT[]))
    );
END;
$$;

REVOKE ALL ON FUNCTION public.acct_export_release(BIGINT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acct_export_release(BIGINT, UUID, TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- acct_export_pending_ids
-- The queue: ids of orders the claim would accept, newest dispatch first.
-- Same rules as acct_export_claim, so the screen never offers an order the
-- claim refuses. Doing this in SQL keeps the open-batch exclusion off the URL
-- (a PostgREST `not.in` list grows with every order ever exported).
-- -----------------------------------------------------------------------------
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

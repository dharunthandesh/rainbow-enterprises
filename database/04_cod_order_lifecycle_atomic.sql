-- ==============================================================================
-- Phase 4 – Stage 4.6.2.1B: Atomic COD Order Cancellation, Payment Reconciliation,
-- Product Stock Versioning & Immutable Audit Trail Migration
-- (PROPOSED FINAL MIGRATION - DO NOT EXECUTE WITHOUT APPROVAL)
--
-- Prerequisites:
--   1. database/01_consolidated_production_schema.sql deployed
--   2. database/03_cod_order_atomic_rpc.sql deployed
--   Deploy together with database/05_cod_create_order_coupon_id_amendment.sql
--   during a brief maintenance window alongside Stage 4.6.2.2 Admin API updates.
--
-- Security & Integrity Guarantees:
--   - Idempotent DDL safe for repeated execution; never alters or backfills
--     historical order rows.
--   - Never relies solely on a session GUC as an authorization boundary: trigger
--     enforces caller role + state-machine invariants + single-action isolation
--     + financial immutability, and RPCs clear app.order_lifecycle_rpc right after use.
--   - Requires p_acknowledge_missing_products = true if any ordered product SKU
--     is missing; distinguishes complete, partial, and unsuccessful restoration.
--   - Protects historical ordered SKUs and redeemed coupons via RESTRICT / DELETE guards.
--   - Adds monotonic products.version for admin stock optimistic concurrency (HTTP 409).
-- ==============================================================================

-- ──────────────────────────────────────────────────────────────────────────────
-- 1. ADDITIVE COLUMNS & CONSTRAINTS ON public.orders AND public.products
-- ──────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.orders
    ADD COLUMN IF NOT EXISTS coupon_id                UUID REFERENCES public.coupons(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS cancelled_at             TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS cancelled_by             UUID REFERENCES auth.users(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS cancellation_reason      TEXT,
    ADD COLUMN IF NOT EXISTS stock_restored           BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS stock_restoration_status TEXT NOT NULL DEFAULT 'none'
                                 CHECK (stock_restoration_status IN ('none', 'complete', 'partial', 'unsuccessful', 'no_items')),
    ADD COLUMN IF NOT EXISTS coupon_restored          BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_orders_coupon_id ON public.orders(coupon_id);

-- Monotonic version token on public.products for optimistic concurrency (Stage 4.6.2.2)
ALTER TABLE public.products
    ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1);

CREATE OR REPLACE FUNCTION public.bump_product_version()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    NEW.version := COALESCE(OLD.version, 0) + 1;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_products_bump_version ON public.products;
CREATE TRIGGER trigger_products_bump_version
    BEFORE UPDATE ON public.products
    FOR EACH ROW EXECUTE FUNCTION public.bump_product_version();

-- Prevent destructive deletion of products referenced by historical order items
-- (admins should deactivate via is_active = false instead)
CREATE OR REPLACE FUNCTION public.prevent_referenced_product_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.order_items oi
        WHERE oi.product_id = OLD.id
        LIMIT 1
    ) THEN
        RAISE EXCEPTION 'PRODUCT_REFERENCED: Product "%" (%) cannot be deleted because it appears in order history. Deactivate it (is_active = false) instead.', OLD.name, OLD.id;
    END IF;
    RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trigger_prevent_referenced_product_deletion ON public.products;
CREATE TRIGGER trigger_prevent_referenced_product_deletion
    BEFORE DELETE ON public.products
    FOR EACH ROW EXECUTE FUNCTION public.prevent_referenced_product_deletion();

-- ──────────────────────────────────────────────────────────────────────────────
-- 2. COD PAYMENT COLLECTION LEDGER TABLE
-- ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.cod_payment_collections (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id             UUID NOT NULL UNIQUE REFERENCES public.orders(id) ON DELETE RESTRICT,
    order_number         TEXT NOT NULL,
    amount               NUMERIC(10, 2) NOT NULL CHECK (amount >= 0),
    currency             TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    collected_by         UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    collection_reference TEXT,
    notes                TEXT,
    collected_at         TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_cod_collections_collected_by ON public.cod_payment_collections(collected_by);
CREATE INDEX IF NOT EXISTS idx_cod_collections_collected_at ON public.cod_payment_collections(collected_at DESC);

-- ──────────────────────────────────────────────────────────────────────────────
-- 3. IMMUTABLE ORDER OPERATIONAL AUDIT TRAIL TABLE
-- ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.order_audit_logs (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id                UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
    order_number            TEXT NOT NULL,
    action                  TEXT NOT NULL CHECK (
                                action IN (
                                    'cod_order_cancelled',
                                    'cod_payment_collected',
                                    'order_status_updated'
                                )
                            ),
    actor_admin_id          UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    previous_status         TEXT NOT NULL,
    new_status              TEXT NOT NULL,
    previous_payment_status TEXT NOT NULL,
    new_payment_status      TEXT NOT NULL,
    reason_or_reference     TEXT,
    restored_items          JSONB,
    coupon_id               UUID,
    coupon_code             TEXT,
    coupon_restored         BOOLEAN NOT NULL DEFAULT false,
    amount                  NUMERIC(10, 2),
    metadata                JSONB NOT NULL DEFAULT '{}'::JSONB,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_order_audit_logs_order_id   ON public.order_audit_logs(order_id);
CREATE INDEX IF NOT EXISTS idx_order_audit_logs_action     ON public.order_audit_logs(action);
CREATE INDEX IF NOT EXISTS idx_order_audit_logs_actor_id   ON public.order_audit_logs(actor_admin_id);
CREATE INDEX IF NOT EXISTS idx_order_audit_logs_created_at ON public.order_audit_logs(created_at DESC);

-- Append-only immutability trigger blocking UPDATE, DELETE, and TRUNCATE
CREATE OR REPLACE FUNCTION public.prevent_audit_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'IMMUTABLE_LEDGER: Records in "%" are append-only and cannot be modified, deleted, or truncated.', TG_TABLE_NAME;
END;
$$;

-- Restrict direct INSERTs to trusted SECURITY DEFINER lifecycle RPCs or DB superuser maintenance
CREATE OR REPLACE FUNCTION public.guard_audit_ledger_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_rpc_context TEXT := COALESCE(pg_catalog.current_setting('app.order_lifecycle_rpc', true), '');
BEGIN
    IF session_user IN ('postgres', 'supabase_admin') AND pg_catalog.pg_trigger_depth() <= 1 AND v_rpc_context = '' THEN
        RETURN NEW;
    END IF;

    IF current_user IN ('postgres', 'supabase_admin')
       AND v_rpc_context IN ('cancel_cod_order_atomic', 'mark_cod_order_paid_atomic', 'advance_order_status_atomic') THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'IMMUTABLE_LEDGER: Direct inserts into "%" outside approved lifecycle RPCs are prohibited.', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trigger_cod_collections_immutable ON public.cod_payment_collections;
CREATE TRIGGER trigger_cod_collections_immutable
    BEFORE UPDATE OR DELETE ON public.cod_payment_collections
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_ledger_mutation();

DROP TRIGGER IF EXISTS trigger_cod_collections_no_truncate ON public.cod_payment_collections;
CREATE TRIGGER trigger_cod_collections_no_truncate
    BEFORE TRUNCATE ON public.cod_payment_collections
    FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_audit_ledger_mutation();

DROP TRIGGER IF EXISTS trigger_cod_collections_guard_insert ON public.cod_payment_collections;
CREATE TRIGGER trigger_cod_collections_guard_insert
    BEFORE INSERT ON public.cod_payment_collections
    FOR EACH ROW EXECUTE FUNCTION public.guard_audit_ledger_insert();

DROP TRIGGER IF EXISTS trigger_order_audit_logs_immutable ON public.order_audit_logs;
CREATE TRIGGER trigger_order_audit_logs_immutable
    BEFORE UPDATE OR DELETE ON public.order_audit_logs
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_ledger_mutation();

DROP TRIGGER IF EXISTS trigger_order_audit_logs_no_truncate ON public.order_audit_logs;
CREATE TRIGGER trigger_order_audit_logs_no_truncate
    BEFORE TRUNCATE ON public.order_audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_audit_ledger_mutation();

DROP TRIGGER IF EXISTS trigger_order_audit_logs_guard_insert ON public.order_audit_logs;
CREATE TRIGGER trigger_order_audit_logs_guard_insert
    BEFORE INSERT ON public.order_audit_logs
    FOR EACH ROW EXECUTE FUNCTION public.guard_audit_ledger_insert();

-- ──────────────────────────────────────────────────────────────────────────────
-- 4. DIRECT-UPDATE GUARD TRIGGER ON public.orders
-- ──────────────────────────────────────────────────────────────────────────────
-- Enforces invariants across ALL client & service_role UPDATEs on public.orders:
--   - Blocks tampering with financial totals, coupon identity, order ownership,
--     order_number, payment_method, or cancellation audit columns outside RPCs.
--   - Requires SECURITY DEFINER RPC execution context (current_user = 'postgres'
--     or 'supabase_admin' inside RPC + matching app.order_lifecycle_rpc), NOT
--     merely a settable session variable.
--   - Blocks changing multiple protected lifecycle axes in a single UPDATE.
--   - Enforces terminal-state protection (Cancelled and Delivered status lock).
CREATE OR REPLACE FUNCTION public.guard_cod_order_lifecycle_mutations()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_rpc_context      TEXT := COALESCE(pg_catalog.current_setting('app.order_lifecycle_rpc', true), '');
    v_is_direct_dba    BOOLEAN := (session_user IN ('postgres', 'supabase_admin') AND v_rpc_context = '');
    v_is_trusted_rpc   BOOLEAN := (
        current_user IN ('postgres', 'supabase_admin')
        AND v_rpc_context IN ('cancel_cod_order_atomic', 'mark_cod_order_paid_atomic', 'advance_order_status_atomic')
    );
BEGIN
    IF v_is_direct_dba THEN
        RETURN NEW;
    END IF;

    -- 1. Never allow altering immutable order identity, customer ownership, or frozen financials via API updates
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.order_number IS DISTINCT FROM OLD.order_number
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.payment_method IS DISTINCT FROM OLD.payment_method
       OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
       OR NEW.shipping_cost IS DISTINCT FROM OLD.shipping_cost
       OR NEW.discount_amount IS DISTINCT FROM OLD.discount_amount
       OR NEW.coupon_code IS DISTINCT FROM OLD.coupon_code
       OR NEW.coupon_id IS DISTINCT FROM OLD.coupon_id
       OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'ORDER_LIFECYCLE_BYPASS: Order identity, ownership, payment method, and financial snapshots are immutable.';
    END IF;

    -- 2. Never allow changing both status and payment_status in a single UPDATE
    IF (NEW.status IS DISTINCT FROM OLD.status) AND (NEW.payment_status IS DISTINCT FROM OLD.payment_status) THEN
        RAISE EXCEPTION 'ORDER_LIFECYCLE_BYPASS: Fulfillment status and payment status must transition through separate atomic operations.';
    END IF;

    -- 3. Terminal status enforcement for all orders
    IF OLD.status = 'Cancelled' AND NEW.status IS DISTINCT FROM 'Cancelled' THEN
        RAISE EXCEPTION 'ORDER_INVALID_STATE: Cancelled orders cannot transition to "%".', NEW.status;
    END IF;

    IF OLD.status = 'Delivered' AND NEW.status IS DISTINCT FROM 'Delivered' THEN
        RAISE EXCEPTION 'ORDER_INVALID_STATE: Delivered orders cannot change fulfillment status to "%".', NEW.status;
    END IF;

    -- 4. Cancellation audit columns can only be set inside cancel_cod_order_atomic
    IF (
        NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
        OR NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by
        OR NEW.cancellation_reason IS DISTINCT FROM OLD.cancellation_reason
        OR NEW.stock_restored IS DISTINCT FROM OLD.stock_restored
        OR NEW.stock_restoration_status IS DISTINCT FROM OLD.stock_restoration_status
        OR NEW.coupon_restored IS DISTINCT FROM OLD.coupon_restored
    ) THEN
        IF NOT (v_is_trusted_rpc AND v_rpc_context = 'cancel_cod_order_atomic') THEN
            RAISE EXCEPTION 'ORDER_LIFECYCLE_BYPASS: Cancellation audit metadata can only be written by public.cancel_cod_order_atomic.';
        END IF;
    END IF;

    -- 5. COD lifecycle guards
    IF pg_catalog.lower(pg_catalog.btrim(OLD.payment_method)) = 'cod' THEN
        IF NEW.status = 'Cancelled' AND OLD.status IS DISTINCT FROM 'Cancelled' THEN
            IF NOT (v_is_trusted_rpc AND v_rpc_context = 'cancel_cod_order_atomic') THEN
                RAISE EXCEPTION 'ORDER_LIFECYCLE_BYPASS: COD cancellations must execute through public.cancel_cod_order_atomic.';
            END IF;
        END IF;

        IF NEW.payment_status = 'paid' AND OLD.payment_status IS DISTINCT FROM 'paid' THEN
            IF NOT (v_is_trusted_rpc AND v_rpc_context = 'mark_cod_order_paid_atomic') THEN
                RAISE EXCEPTION 'ORDER_LIFECYCLE_BYPASS: COD payment reconciliation must execute through public.mark_cod_order_paid_atomic.';
            END IF;
        END IF;

        IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'Cancelled' THEN
            IF NOT (v_is_trusted_rpc AND v_rpc_context = 'advance_order_status_atomic') THEN
                RAISE EXCEPTION 'ORDER_LIFECYCLE_BYPASS: Order status progression must execute through public.advance_order_status_atomic.';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_guard_cod_order_lifecycle ON public.orders;
CREATE TRIGGER trigger_guard_cod_order_lifecycle
    BEFORE UPDATE ON public.orders
    FOR EACH ROW EXECUTE FUNCTION public.guard_cod_order_lifecycle_mutations();

-- ──────────────────────────────────────────────────────────────────────────────
-- 5. ATOMIC COD CANCELLATION RPC: cancel_cod_order_atomic
-- ──────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cancel_cod_order_atomic(
    p_order_id                     UUID,
    p_admin_id                     UUID,
    p_reason                       TEXT,
    p_acknowledge_missing_products BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_actor_is_admin      BOOLEAN;
    v_reason              TEXT := pg_catalog.btrim(COALESCE(p_reason, ''));
    v_ack_missing         BOOLEAN := COALESCE(p_acknowledge_missing_products, false);
    v_now                 TIMESTAMPTZ := pg_catalog.now();
    v_order               public.orders%ROWTYPE;
    v_updated_order       public.orders%ROWTYPE;
    v_existing_audit      public.order_audit_logs%ROWTYPE;
    v_item_agg            RECORD;
    v_product             public.products%ROWTYPE;
    v_coupon              public.coupons%ROWTYPE;
    v_restored_items      JSONB := '[]'::JSONB;
    v_restored_count      INTEGER := 0;
    v_skipped_count       INTEGER := 0;
    v_complete_restore    BOOLEAN := false;
    v_stock_status        TEXT := 'no_items';
    v_coupon_restored     BOOLEAN := false;
    v_coupon_status       TEXT := 'none';
    v_audit_row           public.order_audit_logs%ROWTYPE;
BEGIN
    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'ORDER_VALIDATION: Target order UUID is required.';
    END IF;

    IF p_admin_id IS NULL THEN
        RAISE EXCEPTION 'ADMIN_UNAUTHORIZED: Acting administrator ID is required.';
    END IF;

    IF pg_catalog.char_length(v_reason) < 3 OR pg_catalog.char_length(v_reason) > 500 THEN
        RAISE EXCEPTION 'ORDER_VALIDATION: Cancellation reason must be between 3 and 500 characters.';
    END IF;

    SELECT p.is_admin
    INTO v_actor_is_admin
    FROM public.profiles p
    WHERE p.id = p_admin_id;

    IF NOT FOUND OR v_actor_is_admin IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'ADMIN_FORBIDDEN: Acting user does not hold active administrator privileges.';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT *
    INTO v_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Target order was not found.';
    END IF;

    IF pg_catalog.lower(pg_catalog.btrim(v_order.payment_method)) <> 'cod' THEN
        RAISE EXCEPTION 'ORDER_INVALID_PAYMENT_METHOD: cancel_cod_order_atomic supports COD orders only.';
    END IF;

    -- Idempotent return for already-cancelled orders (never restores stock/coupon twice)
    IF v_order.status = 'Cancelled' THEN
        SELECT *
        INTO v_existing_audit
        FROM public.order_audit_logs l
        WHERE l.order_id = v_order.id
          AND l.action = 'cod_order_cancelled'
        ORDER BY l.created_at DESC
        LIMIT 1;

        IF NOT FOUND THEN
            RETURN pg_catalog.jsonb_build_object(
                'deduplicated', true,
                'historical_pre_migration', true,
                'stock_restored', false,
                'stock_restoration_status', 'none',
                'coupon_restored', false,
                'order', pg_catalog.to_jsonb(v_order),
                'audit', NULL
            );
        END IF;

        IF pg_catalog.btrim(COALESCE(v_existing_audit.reason_or_reference, '')) IS DISTINCT FROM v_reason THEN
            RAISE EXCEPTION 'ORDER_CONFLICT: Order "%" is already cancelled with a different reason.', v_order.order_number;
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', true,
            'historical_pre_migration', false,
            'stock_restored', v_order.stock_restored,
            'stock_restoration_status', v_order.stock_restoration_status,
            'coupon_restored', v_order.coupon_restored,
            'order', pg_catalog.to_jsonb(v_order),
            'audit', pg_catalog.to_jsonb(v_existing_audit)
        );
    END IF;

    IF v_order.payment_status IN ('paid', 'refunded') THEN
        RAISE EXCEPTION 'ORDER_CONFLICT: Cannot cancel COD order "%" with payment status "%".', v_order.order_number, v_order.payment_status;
    END IF;

    IF v_order.status = 'Delivered' THEN
        RAISE EXCEPTION 'ORDER_INVALID_STATE: Delivered order "%" cannot be cancelled.', v_order.order_number;
    END IF;

    IF v_order.status = 'Shipped' THEN
        RAISE EXCEPTION 'ORDER_SHIPPED_REQUIRES_RETURN: Shipped order "%" cannot be auto-cancelled with automatic stock restoration; use a return-to-inventory workflow once goods are received.', v_order.order_number;
    END IF;

    IF v_order.status NOT IN ('New', 'Accepted', 'Packed') THEN
        RAISE EXCEPTION 'ORDER_INVALID_STATE: Order "%" with status "%" cannot be cancelled.', v_order.order_number, v_order.status;
    END IF;

    IF v_order.stock_restored OR v_order.stock_restoration_status <> 'none' OR v_order.coupon_restored THEN
        RAISE EXCEPTION 'ORDER_CONFLICT: Order "%" already has restoration flags recorded.', v_order.order_number;
    END IF;

    -- Lock products in ascending UUID order and restore persisted order_items quantities
    FOR v_item_agg IN
        SELECT
            oi.product_id,
            pg_catalog.min(oi.product_name) AS product_name,
            pg_catalog.sum(oi.quantity)::INTEGER AS total_qty
        FROM public.order_items oi
        WHERE oi.order_id = v_order.id
        GROUP BY oi.product_id, CASE WHEN oi.product_id IS NULL THEN oi.id ELSE NULL::UUID END
        ORDER BY oi.product_id ASC NULLS LAST
    LOOP
        IF v_item_agg.product_id IS NULL THEN
            v_skipped_count := v_skipped_count + 1;
            v_restored_items := v_restored_items || pg_catalog.jsonb_build_object(
                'product_id', NULL,
                'product_name', v_item_agg.product_name,
                'quantity', v_item_agg.total_qty,
                'outcome', 'skipped_unlinked_deleted_product'
            );
            CONTINUE;
        END IF;

        SELECT *
        INTO v_product
        FROM public.products p
        WHERE p.id = v_item_agg.product_id
        FOR UPDATE;

        IF NOT FOUND THEN
            v_skipped_count := v_skipped_count + 1;
            v_restored_items := v_restored_items || pg_catalog.jsonb_build_object(
                'product_id', v_item_agg.product_id,
                'product_name', v_item_agg.product_name,
                'quantity', v_item_agg.total_qty,
                'outcome', 'skipped_missing_product'
            );
            CONTINUE;
        END IF;

        -- Restore inactive SKU stock without reactivating it (triggers bump_product_version)
        UPDATE public.products
        SET stock = stock + v_item_agg.total_qty
        WHERE id = v_product.id;

        v_restored_count := v_restored_count + 1;
        v_restored_items := v_restored_items || pg_catalog.jsonb_build_object(
            'product_id', v_product.id,
            'product_name', v_product.name,
            'quantity', v_item_agg.total_qty,
            'previous_stock', v_product.stock,
            'new_stock', v_product.stock + v_item_agg.total_qty,
            'product_is_active', v_product.is_active,
            'outcome', CASE WHEN v_product.is_active THEN 'restored' ELSE 'restored_inactive_sku' END
        );
    END LOOP;

    -- Fail closed when any ordered SKU is missing unless admin explicitly acknowledges partial/failed restock
    IF v_skipped_count > 0 AND NOT v_ack_missing THEN
        RAISE EXCEPTION 'MISSING_PRODUCT_REQUIRES_ACK: % SKU line(s) in order "%" no longer exist in the catalog. Confirm cancellation acknowledgement to cancel without full stock restoration.', v_skipped_count, v_order.order_number;
    END IF;

    IF v_restored_count = 0 AND v_skipped_count = 0 THEN
        v_stock_status := 'no_items';
        v_complete_restore := false;
    ELSIF v_restored_count > 0 AND v_skipped_count = 0 THEN
        v_stock_status := 'complete';
        v_complete_restore := true;
    ELSIF v_restored_count > 0 AND v_skipped_count > 0 THEN
        v_stock_status := 'partial';
        v_complete_restore := false; -- Never mark stock_restored = true when items were skipped
    ELSE
        v_stock_status := 'unsuccessful';
        v_complete_restore := false;
    END IF;

    -- Restore original redeemed coupon usage strictly via exact coupon_id UUID match
    IF v_order.coupon_code IS NOT NULL THEN
        IF v_order.coupon_id IS NULL THEN
            v_coupon_restored := false;
            v_coupon_status := 'skipped_unlinked_legacy_coupon';
        ELSE
            SELECT *
            INTO v_coupon
            FROM public.coupons c
            WHERE c.id = v_order.coupon_id
            FOR UPDATE;

            IF NOT FOUND THEN
                v_coupon_restored := false;
                v_coupon_status := 'skipped_deleted_coupon';
            ELSIF v_coupon.times_used <= 0 THEN
                v_coupon_restored := false;
                v_coupon_status := 'skipped_zero_usage_counter';
            ELSE
                UPDATE public.coupons
                SET times_used = GREATEST(0, times_used - 1)
                WHERE id = v_coupon.id;

                v_coupon_restored := true;
                v_coupon_status := 'restored';
            END IF;
        END IF;
    END IF;

    PERFORM pg_catalog.set_config('app.order_lifecycle_rpc', 'cancel_cod_order_atomic', true);

    UPDATE public.orders
    SET
        status = 'Cancelled',
        cancelled_at = v_now,
        cancelled_by = p_admin_id,
        cancellation_reason = v_reason,
        stock_restored = v_complete_restore,
        stock_restoration_status = v_stock_status,
        coupon_restored = v_coupon_restored
    WHERE id = v_order.id
    RETURNING * INTO v_updated_order;

    INSERT INTO public.order_audit_logs (
        order_id,
        order_number,
        action,
        actor_admin_id,
        previous_status,
        new_status,
        previous_payment_status,
        new_payment_status,
        reason_or_reference,
        restored_items,
        coupon_id,
        coupon_code,
        coupon_restored,
        metadata
    ) VALUES (
        v_order.id,
        v_order.order_number,
        'cod_order_cancelled',
        p_admin_id,
        v_order.status,
        'Cancelled',
        v_order.payment_status,
        v_order.payment_status,
        v_reason,
        v_restored_items,
        v_order.coupon_id,
        v_order.coupon_code,
        v_coupon_restored,
        pg_catalog.jsonb_build_object(
            'stock_restoration_status', v_stock_status,
            'restored_sku_count', v_restored_count,
            'skipped_sku_count', v_skipped_count,
            'acknowledged_missing_products', v_ack_missing,
            'coupon_restoration_status', v_coupon_status
        )
    )
    RETURNING * INTO v_audit_row;

    -- Immediately clear transaction-local context after protected DML completes
    PERFORM pg_catalog.set_config('app.order_lifecycle_rpc', '', true);

    RETURN pg_catalog.jsonb_build_object(
        'deduplicated', false,
        'historical_pre_migration', false,
        'stock_restored', v_complete_restore,
        'stock_restoration_status', v_stock_status,
        'coupon_restored', v_coupon_restored,
        'order', pg_catalog.to_jsonb(v_updated_order),
        'audit', pg_catalog.to_jsonb(v_audit_row)
    );
END;
$$;

-- ──────────────────────────────────────────────────────────────────────────────
-- 6. ATOMIC COD PAYMENT RECONCILIATION RPC: mark_cod_order_paid_atomic
-- ──────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.mark_cod_order_paid_atomic(
    p_order_id             UUID,
    p_admin_id             UUID,
    p_collection_reference TEXT DEFAULT NULL,
    p_notes                TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_actor_is_admin      BOOLEAN;
    v_ref                 TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_collection_reference, '')), '');
    v_notes               TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
    v_now                 TIMESTAMPTZ := pg_catalog.now();
    v_order               public.orders%ROWTYPE;
    v_updated_order       public.orders%ROWTYPE;
    v_existing_collection public.cod_payment_collections%ROWTYPE;
    v_collection_row      public.cod_payment_collections%ROWTYPE;
    v_audit_row           public.order_audit_logs%ROWTYPE;
BEGIN
    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'ORDER_VALIDATION: Target order UUID is required.';
    END IF;

    IF p_admin_id IS NULL THEN
        RAISE EXCEPTION 'ADMIN_UNAUTHORIZED: Acting administrator ID is required.';
    END IF;

    IF v_ref IS NOT NULL AND pg_catalog.char_length(v_ref) > 120 THEN
        RAISE EXCEPTION 'ORDER_VALIDATION: Collection reference must be 120 characters or fewer.';
    END IF;

    IF v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'ORDER_VALIDATION: Reconciliation notes must be 500 characters or fewer.';
    END IF;

    SELECT p.is_admin
    INTO v_actor_is_admin
    FROM public.profiles p
    WHERE p.id = p_admin_id;

    IF NOT FOUND OR v_actor_is_admin IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'ADMIN_FORBIDDEN: Acting user does not hold active administrator privileges.';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT *
    INTO v_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Target order was not found.';
    END IF;

    IF pg_catalog.lower(pg_catalog.btrim(v_order.payment_method)) <> 'cod' THEN
        RAISE EXCEPTION 'ORDER_INVALID_PAYMENT_METHOD: mark_cod_order_paid_atomic supports COD orders only.';
    END IF;

    IF v_order.status = 'Cancelled' THEN
        RAISE EXCEPTION 'ORDER_CONFLICT: Cancelled order "%" cannot be reconciled as paid.', v_order.order_number;
    END IF;

    IF v_order.payment_status IN ('failed', 'refunded') THEN
        RAISE EXCEPTION 'ORDER_CONFLICT: Order "%" has payment status "%" and cannot be marked paid.', v_order.order_number, v_order.payment_status;
    END IF;

    IF v_order.status <> 'Delivered' THEN
        RAISE EXCEPTION 'ORDER_INVALID_STATE: COD payment collection requires fulfillment status "Delivered" (current status: "%").', v_order.status;
    END IF;

    IF v_order.payment_status = 'paid' THEN
        SELECT *
        INTO v_existing_collection
        FROM public.cod_payment_collections c
        WHERE c.order_id = v_order.id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'COD_COLLECTION_CONFLICT: Order "%" is marked paid without a matching COD collection ledger record.', v_order.order_number;
        END IF;

        IF v_existing_collection.collection_reference IS DISTINCT FROM v_ref
           OR v_existing_collection.notes IS DISTINCT FROM v_notes
           OR v_existing_collection.amount IS DISTINCT FROM v_order.total_amount THEN
            RAISE EXCEPTION 'COD_COLLECTION_CONFLICT: COD collection for order "%" was already recorded with different reference or note details.', v_order.order_number;
        END IF;

        SELECT *
        INTO v_audit_row
        FROM public.order_audit_logs l
        WHERE l.order_id = v_order.id
          AND l.action = 'cod_payment_collected'
        ORDER BY l.created_at DESC
        LIMIT 1;

        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', true,
            'order', pg_catalog.to_jsonb(v_order),
            'collection', pg_catalog.to_jsonb(v_existing_collection),
            'audit', pg_catalog.to_jsonb(v_audit_row)
        );
    END IF;

    IF v_order.payment_status <> 'pending' THEN
        RAISE EXCEPTION 'ORDER_CONFLICT: Order "%" is not in pending payment state.', v_order.order_number;
    END IF;

    PERFORM pg_catalog.set_config('app.order_lifecycle_rpc', 'mark_cod_order_paid_atomic', true);

    UPDATE public.orders
    SET payment_status = 'paid'
    WHERE id = v_order.id
    RETURNING * INTO v_updated_order;

    INSERT INTO public.cod_payment_collections (
        order_id,
        order_number,
        amount,
        currency,
        collected_by,
        collection_reference,
        notes,
        collected_at
    ) VALUES (
        v_order.id,
        v_order.order_number,
        v_order.total_amount,
        'INR',
        p_admin_id,
        v_ref,
        v_notes,
        v_now
    )
    RETURNING * INTO v_collection_row;

    INSERT INTO public.order_audit_logs (
        order_id,
        order_number,
        action,
        actor_admin_id,
        previous_status,
        new_status,
        previous_payment_status,
        new_payment_status,
        reason_or_reference,
        amount,
        metadata
    ) VALUES (
        v_order.id,
        v_order.order_number,
        'cod_payment_collected',
        p_admin_id,
        v_order.status,
        v_order.status,
        'pending',
        'paid',
        COALESCE(v_ref, 'COD cash collection confirmed'),
        v_order.total_amount,
        pg_catalog.jsonb_build_object(
            'collection_id', v_collection_row.id,
            'collection_reference', v_ref,
            'notes', v_notes
        )
    )
    RETURNING * INTO v_audit_row;

    PERFORM pg_catalog.set_config('app.order_lifecycle_rpc', '', true);

    RETURN pg_catalog.jsonb_build_object(
        'deduplicated', false,
        'order', pg_catalog.to_jsonb(v_updated_order),
        'collection', pg_catalog.to_jsonb(v_collection_row),
        'audit', pg_catalog.to_jsonb(v_audit_row)
    );
END;
$$;

-- ──────────────────────────────────────────────────────────────────────────────
-- 7. ATOMIC FULFILLMENT STATUS PROGRESSION RPC: advance_order_status_atomic
-- ──────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.advance_order_status_atomic(
    p_order_id    UUID,
    p_admin_id    UUID,
    p_next_status TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_actor_is_admin BOOLEAN;
    v_next_status    TEXT := pg_catalog.btrim(COALESCE(p_next_status, ''));
    v_order          public.orders%ROWTYPE;
    v_updated_order  public.orders%ROWTYPE;
    v_audit_row      public.order_audit_logs%ROWTYPE;
    v_allowed        BOOLEAN := false;
BEGIN
    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'ORDER_VALIDATION: Target order UUID is required.';
    END IF;

    IF p_admin_id IS NULL THEN
        RAISE EXCEPTION 'ADMIN_UNAUTHORIZED: Acting administrator ID is required.';
    END IF;

    IF v_next_status NOT IN ('Accepted', 'Packed', 'Shipped', 'Delivered') THEN
        RAISE EXCEPTION 'ORDER_VALIDATION: Status must be one of Accepted, Packed, Shipped, or Delivered (cancellations must use cancel_cod_order_atomic).';
    END IF;

    SELECT p.is_admin
    INTO v_actor_is_admin
    FROM public.profiles p
    WHERE p.id = p_admin_id;

    IF NOT FOUND OR v_actor_is_admin IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'ADMIN_FORBIDDEN: Acting user does not hold active administrator privileges.';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT *
    INTO v_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Target order was not found.';
    END IF;

    IF v_order.payment_status IN ('failed', 'refunded') THEN
        RAISE EXCEPTION 'ORDER_CONFLICT: Cannot advance order "%" with payment status "%".', v_order.order_number, v_order.payment_status;
    END IF;

    v_allowed := (
        (v_order.status = 'New'      AND v_next_status = 'Accepted') OR
        (v_order.status = 'Accepted' AND v_next_status = 'Packed')   OR
        (v_order.status = 'Packed'   AND v_next_status = 'Shipped')  OR
        (v_order.status = 'Shipped'  AND v_next_status = 'Delivered')
    );

    IF NOT v_allowed THEN
        RAISE EXCEPTION 'ORDER_INVALID_STATE: Invalid status transition from "%" to "%".', v_order.status, v_next_status;
    END IF;

    PERFORM pg_catalog.set_config('app.order_lifecycle_rpc', 'advance_order_status_atomic', true);

    UPDATE public.orders
    SET status = v_next_status
    WHERE id = v_order.id
    RETURNING * INTO v_updated_order;

    INSERT INTO public.order_audit_logs (
        order_id,
        order_number,
        action,
        actor_admin_id,
        previous_status,
        new_status,
        previous_payment_status,
        new_payment_status,
        reason_or_reference
    ) VALUES (
        v_order.id,
        v_order.order_number,
        'order_status_updated',
        p_admin_id,
        v_order.status,
        v_next_status,
        v_order.payment_status,
        v_order.payment_status,
        pg_catalog.format('Fulfillment stage advanced from %s to %s', v_order.status, v_next_status)
    )
    RETURNING * INTO v_audit_row;

    PERFORM pg_catalog.set_config('app.order_lifecycle_rpc', '', true);

    RETURN pg_catalog.jsonb_build_object(
        'order', pg_catalog.to_jsonb(v_updated_order),
        'audit', pg_catalog.to_jsonb(v_audit_row)
    );
END;
$$;

-- ──────────────────────────────────────────────────────────────────────────────
-- 8. ROW LEVEL SECURITY & LEAST-PRIVILEGE GRANTS
-- ──────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.cod_payment_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_audit_logs        ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "cod_collections_admin_select" ON public.cod_payment_collections;
CREATE POLICY "cod_collections_admin_select"
    ON public.cod_payment_collections FOR SELECT
    USING (public.is_admin());

DROP POLICY IF EXISTS "order_audit_logs_admin_select" ON public.order_audit_logs;
CREATE POLICY "order_audit_logs_admin_select"
    ON public.order_audit_logs FOR SELECT
    USING (public.is_admin());

REVOKE ALL ON TABLE public.cod_payment_collections FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.order_audit_logs        FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.cod_payment_collections TO service_role;
GRANT ALL ON TABLE public.order_audit_logs        TO service_role;

-- Revoke execution on triggers and privileged RPCs from all client roles
REVOKE ALL ON FUNCTION public.bump_product_version()                 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prevent_referenced_product_deletion()  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prevent_audit_ledger_mutation()        FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_audit_ledger_insert()            FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_cod_order_lifecycle_mutations()  FROM PUBLIC, anon, authenticated;

-- Drop old 3-arg overload if migrating from earlier draft
DROP FUNCTION IF EXISTS public.cancel_cod_order_atomic(UUID, UUID, TEXT);

REVOKE ALL ON FUNCTION public.cancel_cod_order_atomic(UUID, UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_cod_order_paid_atomic(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.advance_order_status_atomic(UUID, UUID, TEXT)      FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.cancel_cod_order_atomic(UUID, UUID, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_cod_order_paid_atomic(UUID, UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.advance_order_status_atomic(UUID, UUID, TEXT)      TO service_role;

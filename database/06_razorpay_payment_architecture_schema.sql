-- ============================================================================
-- Rainbow Enterprises — Phase 4.4.2.1 Hardened Migration 06 (Schema, Constraints,
-- Triggers, RLS Policies & Least-Privilege Grants)
-- File: database/06_razorpay_payment_architecture_schema.sql
-- DO NOT EXECUTE WITHOUT EXPLICIT CLIENT / OPERATOR APPROVAL
-- ============================================================================
-- Prerequisites:
--   - database/01_consolidated_production_schema.sql (deployed)
--   - database/02_safe_production_seed.sql (deployed)
--   - database/03_cod_order_atomic_rpc.sql (deployed)
--   - database/04_supabase_rate_limiting_and_nonces.sql + 04b (deployed)
--   - database/05_product_stock_version_concurrency.sql (deployed)
--   - NOTE: Discontinued COD lifecycle files (04_cod_order_lifecycle_atomic.sql,
--     05_cod_create_order_coupon_id_amendment.sql) must NOT be executed.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ────────────────────────────────────────────────────────────────────────────
-- 1. PRODUCT DELETION SAFETY GUARD (COMPLIMENTARY TO MIGRATION 05)
-- ────────────────────────────────────────────────────────────────────────────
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
    ) OR EXISTS (
        SELECT 1
        FROM public.order_inventory_reservations r
        WHERE r.product_id = OLD.id
        LIMIT 1
    ) THEN
        RAISE EXCEPTION 'PRODUCT_REFERENCED: Product "%" (%) cannot be deleted because it appears in orders or inventory reservations. Deactivate it (is_active = false) instead.', OLD.name, OLD.id;
    END IF;
    RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trigger_prevent_referenced_product_deletion ON public.products;
CREATE TRIGGER trigger_prevent_referenced_product_deletion
    BEFORE DELETE ON public.products
    FOR EACH ROW EXECUTE FUNCTION public.prevent_referenced_product_deletion();

-- ────────────────────────────────────────────────────────────────────────────
-- 2. EXTEND public.orders WITH IMMUTABLE PAISE, RESERVATION & OWNERSHIP FIELDS
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.orders
    ADD COLUMN IF NOT EXISTS currency                 TEXT NOT NULL DEFAULT 'INR',
    ADD COLUMN IF NOT EXISTS amount_paise             BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS captured_amount_paise    BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS refunded_amount_paise    BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS coupon_id                UUID REFERENCES public.coupons(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS guest_session_hash       TEXT,
    ADD COLUMN IF NOT EXISTS reservation_status       TEXT NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS reservation_cycle        INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS reservation_expires_at   TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS reservation_released_at  TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS coupon_restored_cycle    INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS gateway_order_state      TEXT NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS active_razorpay_order_id TEXT,
    ADD COLUMN IF NOT EXISTS paid_at                  TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS cancelled_at             TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS cancelled_by             UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS cancellation_source      TEXT NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS cancellation_reason      TEXT,
    ADD COLUMN IF NOT EXISTS requires_manual_review   BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS manual_review_reason     TEXT;

-- Backfill any pre-existing orders cleanly (no-op when orders = 0)
UPDATE public.orders
SET amount_paise = pg_catalog.round(total_amount * 100)::BIGINT,
    captured_amount_paise = CASE
        WHEN payment_status = 'paid' THEN pg_catalog.round(total_amount * 100)::BIGINT
        ELSE 0
    END
WHERE amount_paise = 0 AND total_amount > 0;

-- Drop legacy payment_status CHECK cleanly before adding updated CHECK
DO $$
DECLARE
    v_con_name TEXT;
BEGIN
    FOR v_con_name IN
        SELECT c.conname
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
        JOIN pg_catalog.pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE nsp.nspname = 'public'
          AND rel.relname = 'orders'
          AND c.contype = 'c'
          AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%payment_status%'
    LOOP
        EXECUTE pg_catalog.format('ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS %I', v_con_name);
    END LOOP;
END;
$$;

ALTER TABLE public.orders
    DROP CONSTRAINT IF EXISTS chk_orders_payment_status,
    DROP CONSTRAINT IF EXISTS chk_orders_currency_inr,
    DROP CONSTRAINT IF EXISTS chk_orders_paise_bounds,
    DROP CONSTRAINT IF EXISTS chk_orders_guest_session_hash,
    DROP CONSTRAINT IF EXISTS chk_orders_reservation_status,
    DROP CONSTRAINT IF EXISTS chk_orders_reservation_cycle,
    DROP CONSTRAINT IF EXISTS chk_orders_gateway_order_state,
    DROP CONSTRAINT IF EXISTS chk_orders_cancellation_source,
    ADD CONSTRAINT chk_orders_payment_status
        CHECK (payment_status IN ('pending', 'paid', 'failed', 'partially_refunded', 'refunded')),
    ADD CONSTRAINT chk_orders_currency_inr
        CHECK (currency = 'INR'),
    ADD CONSTRAINT chk_orders_paise_bounds
        CHECK (
            amount_paise >= 0
            AND amount_paise <= 1000000000
            AND captured_amount_paise >= 0
            AND refunded_amount_paise >= 0
            AND refunded_amount_paise <= captured_amount_paise
        ),
    ADD CONSTRAINT chk_orders_guest_session_hash
        CHECK (
            guest_session_hash IS NULL
            OR (user_id IS NULL AND guest_session_hash ~ '^[0-9a-fA-F]{64}$')
        ),
    ADD CONSTRAINT chk_orders_reservation_status
        CHECK (reservation_status IN ('none', 'active', 'consumed', 'released', 'expired', 'capture_conflict_unfulfilled')),
    ADD CONSTRAINT chk_orders_reservation_cycle
        CHECK (reservation_cycle >= 1 AND coupon_restored_cycle >= 0),
    ADD CONSTRAINT chk_orders_gateway_order_state
        CHECK (gateway_order_state IN ('none', 'unclaimed', 'creating', 'created', 'ambiguous', 'failed_terminal')),
    ADD CONSTRAINT chk_orders_cancellation_source
        CHECK (cancellation_source IN ('none', 'customer', 'guest', 'admin', 'system_expiry', 'system_refund', 'late_capture_conflict'));

CREATE INDEX IF NOT EXISTS idx_orders_coupon_id
    ON public.orders (coupon_id);
CREATE INDEX IF NOT EXISTS idx_orders_active_rzp_order_id
    ON public.orders (active_razorpay_order_id)
    WHERE active_razorpay_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_reservation_expiry
    ON public.orders (reservation_expires_at ASC)
    WHERE payment_status = 'pending' AND reservation_status = 'active';
CREATE INDEX IF NOT EXISTS idx_orders_manual_review
    ON public.orders (created_at DESC)
    WHERE requires_manual_review = true;
CREATE INDEX IF NOT EXISTS idx_orders_guest_session_hash
    ON public.orders (guest_session_hash)
    WHERE guest_session_hash IS NOT NULL;

-- Financial snapshot immutability, transition matrix & unpaid/conflict fulfillment guard
CREATE OR REPLACE FUNCTION public.guard_order_financials_and_fulfillment()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_is_lifecycle_rpc BOOLEAN := (
        COALESCE(NULLIF(pg_catalog.current_setting('app.razorpay_lifecycle_rpc', true), ''), '') = 'true'
    );
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF pg_catalog.lower(COALESCE(NEW.payment_method, '')) = 'cod' THEN
            RAISE EXCEPTION 'COD_DISABLED_ONLINE_ONLY: New COD orders are disabled by online-only business rules.';
        END IF;

        NEW.currency := 'INR';
        NEW.amount_paise := (NEW.total_amount * 100)::BIGINT;
        IF NEW.guest_session_hash IS NOT NULL THEN
            NEW.guest_session_hash := pg_catalog.lower(NEW.guest_session_hash);
        END IF;

        IF NEW.user_id IS NULL AND NEW.guest_session_hash IS NULL THEN
            RAISE EXCEPTION 'ORDER_OWNERSHIP_REQUIRED: Guest orders must bind an immutable guest_session_hash.';
        END IF;

        IF NEW.status IN ('Accepted', 'Packed', 'Shipped', 'Delivered')
           AND NEW.payment_status NOT IN ('paid', 'partially_refunded') THEN
            RAISE EXCEPTION 'ORDER_UNPAID_FULFILLMENT_BLOCKED: Order % cannot be created in status % while payment_status is %.', NEW.order_number, NEW.status, NEW.payment_status;
        END IF;
        RETURN NEW;
    END IF;

    -- Immutable pricing, coupon reference, currency, and ownership snapshot
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.order_number IS DISTINCT FROM OLD.order_number
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.guest_session_hash IS DISTINCT FROM OLD.guest_session_hash
       OR NEW.payment_method IS DISTINCT FROM OLD.payment_method
       OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
       OR NEW.shipping_cost IS DISTINCT FROM OLD.shipping_cost
       OR NEW.discount_amount IS DISTINCT FROM OLD.discount_amount
       OR NEW.coupon_code IS DISTINCT FROM OLD.coupon_code
       OR NEW.coupon_id IS DISTINCT FROM OLD.coupon_id
       OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
       OR NEW.amount_paise IS DISTINCT FROM OLD.amount_paise
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'ORDER_FINANCIAL_IMMUTABLE: Order financials, currency, coupon snapshot, and caller ownership cannot be altered.';
    END IF;

    -- Prevent direct client/admin table updates from mutating financial, reservation, gateway, or cancellation state
    -- outside trusted SECURITY DEFINER atomic lifecycle RPCs.
    IF NOT v_is_lifecycle_rpc THEN
        IF NEW.payment_status IS DISTINCT FROM OLD.payment_status
           OR NEW.captured_amount_paise IS DISTINCT FROM OLD.captured_amount_paise
           OR NEW.refunded_amount_paise IS DISTINCT FROM OLD.refunded_amount_paise
           OR NEW.reservation_status IS DISTINCT FROM OLD.reservation_status
           OR NEW.reservation_cycle IS DISTINCT FROM OLD.reservation_cycle
           OR NEW.reservation_expires_at IS DISTINCT FROM OLD.reservation_expires_at
           OR NEW.reservation_released_at IS DISTINCT FROM OLD.reservation_released_at
           OR NEW.coupon_restored_cycle IS DISTINCT FROM OLD.coupon_restored_cycle
           OR NEW.gateway_order_state IS DISTINCT FROM OLD.gateway_order_state
           OR NEW.active_razorpay_order_id IS DISTINCT FROM OLD.active_razorpay_order_id
           OR NEW.paid_at IS DISTINCT FROM OLD.paid_at
           OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
           OR NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by
           OR NEW.cancellation_source IS DISTINCT FROM OLD.cancellation_source
           OR NEW.cancellation_reason IS DISTINCT FROM OLD.cancellation_reason
           OR NEW.requires_manual_review IS DISTINCT FROM OLD.requires_manual_review
           OR NEW.manual_review_reason IS DISTINCT FROM OLD.manual_review_reason THEN
            RAISE EXCEPTION 'ORDER_LIFECYCLE_RPC_REQUIRED: Payment, reservation, gateway, and cancellation state cannot be modified directly.';
        END IF;

        IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'Cancelled' THEN
            RAISE EXCEPTION 'ORDER_CANCEL_USE_ATOMIC_RPC: Direct cancellation update on orders is blocked; use atomic cancellation/refund RPCs.';
        END IF;
    END IF;

    -- Enforce valid fulfillment lifecycle transitions at the database layer
    IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF OLD.status = 'Delivered' THEN
            RAISE EXCEPTION 'ORDER_TRANSITION_INVALID: Delivered order % cannot change status.', OLD.order_number;
        ELSIF OLD.status = 'Cancelled' THEN
            -- Cancelled orders may ONLY reopen via internal expiry-recovery RPC, never after explicit cancel
            IF NOT v_is_lifecycle_rpc
               OR OLD.cancellation_source IN ('customer', 'guest', 'admin', 'system_refund', 'late_capture_conflict')
               OR NEW.status <> 'New' THEN
                RAISE EXCEPTION 'ORDER_CANCELLED_REOPEN_BLOCKED: Cancelled order % (source: %) cannot reopen to %.', OLD.order_number, OLD.cancellation_source, NEW.status;
            END IF;
        ELSIF OLD.status = 'New' AND NEW.status NOT IN ('Accepted', 'Cancelled') THEN
            RAISE EXCEPTION 'ORDER_TRANSITION_INVALID: Invalid transition from New to %.', NEW.status;
        ELSIF OLD.status = 'Accepted' AND NEW.status NOT IN ('Packed', 'Cancelled') THEN
            RAISE EXCEPTION 'ORDER_TRANSITION_INVALID: Invalid transition from Accepted to %.', NEW.status;
        ELSIF OLD.status = 'Packed' AND NEW.status NOT IN ('Shipped', 'Cancelled') THEN
            RAISE EXCEPTION 'ORDER_TRANSITION_INVALID: Invalid transition from Packed to %.', NEW.status;
        ELSIF OLD.status = 'Shipped' AND NEW.status NOT IN ('Delivered', 'Cancelled') THEN
            RAISE EXCEPTION 'ORDER_TRANSITION_INVALID: Invalid transition from Shipped to %.', NEW.status;
        END IF;
    END IF;

    -- Block entering or advancing fulfillment if unpaid, fully refunded, or conflicted.
    -- NOTE: Financial/reconciliation updates that keep NEW.status unchanged (e.g. duplicate capture flagging
    -- requires_manual_review = true while order is already Accepted/Shipped) MUST succeed so financial evidence
    -- is never lost, while blocking any further advancement of NEW.status.
    IF NEW.status IN ('Accepted', 'Packed', 'Shipped', 'Delivered') THEN
        IF NEW.payment_status IN ('pending', 'failed') THEN
            RAISE EXCEPTION 'ORDER_UNPAID_FULFILLMENT_BLOCKED: Order % cannot be in % while payment_status is %.', OLD.order_number, NEW.status, NEW.payment_status;
        END IF;

        IF NEW.status IS DISTINCT FROM OLD.status THEN
            IF NEW.payment_status = 'refunded' THEN
                RAISE EXCEPTION 'ORDER_REFUNDED_FULFILLMENT_BLOCKED: Refunded order % cannot advance to %.', OLD.order_number, NEW.status;
            END IF;
            IF NEW.requires_manual_review = true OR NEW.reservation_status = 'capture_conflict_unfulfilled' THEN
                RAISE EXCEPTION 'ORDER_CONFLICT_FULFILLMENT_BLOCKED: Order % has an unresolved payment/refund conflict and cannot advance to %.', OLD.order_number, NEW.status;
            END IF;
            IF EXISTS (
                SELECT 1
                FROM public.payment_refunds r
                WHERE r.order_id = OLD.id
                  AND r.status IN ('requested', 'submitting', 'reconciling', 'pending', 'ambiguous')
            ) THEN
                RAISE EXCEPTION 'ORDER_REFUND_INFLIGHT_BLOCKED: Order % cannot advance fulfillment while an unresolved refund request exists.', OLD.order_number;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_orders_guard_financials_and_fulfillment ON public.orders;
CREATE TRIGGER trigger_orders_guard_financials_and_fulfillment
    BEFORE INSERT OR UPDATE ON public.orders
    FOR EACH ROW EXECUTE FUNCTION public.guard_order_financials_and_fulfillment();

-- ────────────────────────────────────────────────────────────────────────────
-- 3. EXTEND public.payment_transactions FOR MULTI-ATTEMPT RAZORPAY LIFECYCLE
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.payment_transactions
    ADD COLUMN IF NOT EXISTS amount_paise          BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS captured_amount_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS refunded_amount_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS attempt_number        INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS verification_source   TEXT,
    ADD COLUMN IF NOT EXISTS signature_verified    BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS is_primary_settlement BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS authorized_at         TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS captured_at           TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS failed_at             TIMESTAMPTZ;

UPDATE public.payment_transactions
SET amount_paise = pg_catalog.round(amount * 100)::BIGINT,
    captured_amount_paise = CASE
        WHEN status IN ('captured', 'refunded') THEN pg_catalog.round(amount * 100)::BIGINT
        ELSE 0
    END
WHERE amount_paise = 0 AND amount > 0;

DO $$
DECLARE
    v_con_name TEXT;
BEGIN
    FOR v_con_name IN
        SELECT c.conname
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
        JOIN pg_catalog.pg_namespace nsp ON nsp.oid = rel.relnamespace
        JOIN pg_catalog.pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY(c.conkey)
        WHERE nsp.nspname = 'public'
          AND rel.relname = 'payment_transactions'
          AND c.contype = 'u'
          AND pg_catalog.array_length(c.conkey, 1) = 1
          AND att.attname = 'razorpay_order_id'
    LOOP
        EXECUTE pg_catalog.format('ALTER TABLE public.payment_transactions DROP CONSTRAINT IF EXISTS %I', v_con_name);
    END LOOP;

    FOR v_con_name IN
        SELECT c.conname
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
        JOIN pg_catalog.pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE nsp.nspname = 'public'
          AND rel.relname = 'payment_transactions'
          AND c.contype = 'c'
          AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%status%'
    LOOP
        EXECUTE pg_catalog.format('ALTER TABLE public.payment_transactions DROP CONSTRAINT IF EXISTS %I', v_con_name);
    END LOOP;
END;
$$;

ALTER TABLE public.payment_transactions
    DROP CONSTRAINT IF EXISTS chk_payment_tx_status,
    DROP CONSTRAINT IF EXISTS chk_payment_tx_currency_inr,
    DROP CONSTRAINT IF EXISTS chk_payment_tx_paise_bounds,
    DROP CONSTRAINT IF EXISTS chk_payment_tx_verification_source,
    DROP CONSTRAINT IF EXISTS chk_payment_tx_attempt_number,
    ADD CONSTRAINT chk_payment_tx_status
        CHECK (status IN ('created', 'authorized', 'captured', 'failed', 'partially_refunded', 'refunded')),
    ADD CONSTRAINT chk_payment_tx_currency_inr
        CHECK (currency = 'INR'),
    ADD CONSTRAINT chk_payment_tx_paise_bounds
        CHECK (
            amount_paise >= 0
            AND amount_paise <= 1000000000
            AND captured_amount_paise >= 0
            AND refunded_amount_paise >= 0
            AND refunded_amount_paise <= captured_amount_paise
        ),
    ADD CONSTRAINT chk_payment_tx_verification_source
        CHECK (verification_source IS NULL OR verification_source IN ('checkout_verify', 'webhook', 'reconcile_poll')),
    ADD CONSTRAINT chk_payment_tx_attempt_number
        CHECK (attempt_number >= 1);

CREATE INDEX IF NOT EXISTS idx_payment_tx_rzp_order_id
    ON public.payment_transactions (razorpay_order_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_tx_initial_rzp_order
    ON public.payment_transactions (razorpay_order_id)
    WHERE razorpay_order_id IS NOT NULL AND razorpay_payment_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_tx_one_primary_settlement
    ON public.payment_transactions (order_id)
    WHERE is_primary_settlement = true;

-- ────────────────────────────────────────────────────────────────────────────
-- 4. INVENTORY RESERVATION LEDGER (EXACTLY-ONCE RESTORATION PER CYCLE)
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.order_inventory_reservations (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id          UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    reservation_cycle INTEGER NOT NULL DEFAULT 1 CHECK (reservation_cycle >= 1),
    product_id        UUID REFERENCES public.products(id) ON DELETE SET NULL,
    quantity          INTEGER NOT NULL CHECK (quantity > 0),
    status            TEXT NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'consumed', 'released', 'expired')),
    expires_at        TIMESTAMPTZ NOT NULL,
    restored_at       TIMESTAMPTZ,
    consumed_at       TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    UNIQUE (order_id, reservation_cycle, product_id)
);

CREATE INDEX IF NOT EXISTS idx_order_inv_res_active_exp
    ON public.order_inventory_reservations (expires_at ASC)
    WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_order_inv_res_product_id
    ON public.order_inventory_reservations (product_id);

DROP TRIGGER IF EXISTS trigger_order_inv_reservations_updated_at ON public.order_inventory_reservations;
CREATE TRIGGER trigger_order_inv_reservations_updated_at
    BEFORE UPDATE ON public.order_inventory_reservations
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ────────────────────────────────────────────────────────────────────────────
-- 5. RAZORPAY ORDER CREATION LEASES & GATEWAY ATTEMPTS (WITH FENCING TOKENS)
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.razorpay_order_attempts (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id           UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    attempt_number     INTEGER NOT NULL CHECK (attempt_number >= 1),
    receipt            TEXT NOT NULL UNIQUE CHECK (pg_catalog.char_length(receipt) BETWEEN 3 AND 40),
    razorpay_order_id  TEXT UNIQUE,
    amount_paise       BIGINT NOT NULL CHECK (amount_paise > 0),
    currency           TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    status             TEXT NOT NULL DEFAULT 'creating'
                           CHECK (status IN ('creating', 'reconciling', 'created', 'ambiguous', 'reconciled_absent', 'failed_terminal', 'superseded')),
    is_active          BOOLEAN NOT NULL DEFAULT true,
    fencing_token      BIGINT NOT NULL DEFAULT 1 CHECK (fencing_token >= 1),
    lease_token        UUID NOT NULL DEFAULT gen_random_uuid(),
    lease_expires_at   TIMESTAMPTZ,
    reconcile_count    INTEGER NOT NULL DEFAULT 0 CHECK (reconcile_count >= 0),
    last_reconciled_at TIMESTAMPTZ,
    error_code         TEXT,
    error_description  TEXT,
    gateway_response   JSONB,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    UNIQUE (order_id, attempt_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_rzp_order_attempt_inflight
    ON public.razorpay_order_attempts (order_id)
    WHERE status IN ('creating', 'reconciling');
CREATE UNIQUE INDEX IF NOT EXISTS uq_rzp_order_attempt_active_created
    ON public.razorpay_order_attempts (order_id)
    WHERE status = 'created' AND is_active = true;

DROP TRIGGER IF EXISTS trigger_rzp_order_attempts_updated_at ON public.razorpay_order_attempts;
CREATE TRIGGER trigger_rzp_order_attempts_updated_at
    BEFORE UPDATE ON public.razorpay_order_attempts
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ────────────────────────────────────────────────────────────────────────────
-- 6. WEBHOOK EVENT DEDUPLICATION & RETRYABLE INBOX LEDGER
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.payment_webhook_events (
    event_id            TEXT PRIMARY KEY CHECK (pg_catalog.char_length(event_id) BETWEEN 4 AND 128),
    event_type          TEXT NOT NULL,
    order_id            UUID REFERENCES public.orders(id) ON DELETE SET NULL,
    razorpay_order_id   TEXT,
    razorpay_payment_id TEXT,
    razorpay_refund_id  TEXT,
    payload_sha256      TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-fA-F]{64}$'),
    processing_status   TEXT NOT NULL DEFAULT 'processing'
                            CHECK (processing_status IN ('processing', 'processed', 'ignored_duplicate', 'unmatched_order', 'ambiguous_reconciliation', 'failed')),
    processing_note     TEXT,
    received_at         TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    processed_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_payment_webhooks_order_id
    ON public.payment_webhook_events (order_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_webhooks_rzp_payment_id
    ON public.payment_webhook_events (razorpay_payment_id)
    WHERE razorpay_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payment_webhooks_unmatched
    ON public.payment_webhook_events (received_at DESC)
    WHERE processing_status IN ('unmatched_order', 'ambiguous_reconciliation', 'failed');

-- ────────────────────────────────────────────────────────────────────────────
-- 7. REFUNDS & REFUND IDEMPOTENCY LEDGER
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.payment_refunds (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id                  UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
    payment_transaction_id    UUID NOT NULL REFERENCES public.payment_transactions(id) ON DELETE RESTRICT,
    razorpay_payment_id       TEXT NOT NULL,
    razorpay_refund_id        TEXT UNIQUE,
    idempotency_key           TEXT NOT NULL UNIQUE CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 10 AND 128),
    requested_amount_paise    BIGINT NOT NULL CHECK (requested_amount_paise > 0),
    currency                  TEXT NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    status                    TEXT NOT NULL DEFAULT 'requested'
                                  CHECK (status IN ('requested', 'submitting', 'reconciling', 'pending', 'ambiguous', 'processed', 'failed')),
    fencing_token             BIGINT NOT NULL DEFAULT 1 CHECK (fencing_token >= 1),
    lease_token               UUID NOT NULL DEFAULT gen_random_uuid(),
    lease_expires_at          TIMESTAMPTZ,
    reason                    TEXT,
    requested_by              UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    gateway_error_code        TEXT,
    gateway_error_description TEXT,
    gateway_response          JSONB,
    processed_at              TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_payment_refunds_order_id
    ON public.payment_refunds (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_refunds_tx_status
    ON public.payment_refunds (payment_transaction_id, status);

DROP TRIGGER IF EXISTS trigger_payment_refunds_updated_at ON public.payment_refunds;
CREATE TRIGGER trigger_payment_refunds_updated_at
    BEFORE UPDATE ON public.payment_refunds
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ────────────────────────────────────────────────────────────────────────────
-- 8. IMMUTABLE APPEND-ONLY ORDER & PAYMENT LIFECYCLE AUDIT LEDGER
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.order_lifecycle_audit_logs (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id       UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
    order_number   TEXT NOT NULL,
    event_type     TEXT NOT NULL,
    actor_type     TEXT NOT NULL CHECK (actor_type IN ('customer', 'guest', 'admin', 'webhook', 'system')),
    actor_user_id  UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    details        JSONB NOT NULL DEFAULT '{}'::JSONB,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_order_audit_order_id
    ON public.order_lifecycle_audit_logs (order_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'AUDIT_LEDGER_IMMUTABLE: Audit record % cannot be updated or deleted.', OLD.id;
END;
$$;

DROP TRIGGER IF EXISTS trigger_order_audit_append_only ON public.order_lifecycle_audit_logs;
CREATE TRIGGER trigger_order_audit_append_only
    BEFORE UPDATE OR DELETE ON public.order_lifecycle_audit_logs
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

-- ────────────────────────────────────────────────────────────────────────────
-- 9. ROW LEVEL SECURITY & STRICT LEAST-PRIVILEGE GRANTS
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.order_inventory_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.razorpay_order_attempts      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_webhook_events       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_refunds              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_lifecycle_audit_logs   ENABLE ROW LEVEL SECURITY;

-- Zero privileges for public/client roles on internal payment & audit tables
REVOKE ALL ON TABLE public.order_inventory_reservations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.razorpay_order_attempts      FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.payment_webhook_events       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.payment_refunds              FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.order_lifecycle_audit_logs   FROM PUBLIC, anon, authenticated;

-- Minimum required privileges for service_role (no direct table mutations where RPC-only suffices)
REVOKE ALL ON TABLE public.order_inventory_reservations FROM service_role;
REVOKE ALL ON TABLE public.razorpay_order_attempts      FROM service_role;
REVOKE ALL ON TABLE public.payment_webhook_events       FROM service_role;
REVOKE ALL ON TABLE public.payment_refunds              FROM service_role;
REVOKE ALL ON TABLE public.order_lifecycle_audit_logs   FROM service_role;

GRANT SELECT ON TABLE public.order_inventory_reservations TO service_role;
GRANT SELECT ON TABLE public.razorpay_order_attempts      TO service_role;
GRANT SELECT ON TABLE public.payment_webhook_events       TO service_role;
GRANT SELECT ON TABLE public.payment_refunds              TO service_role;
GRANT SELECT ON TABLE public.order_lifecycle_audit_logs   TO service_role;

-- Retire legacy COD RPC execution even for service_role (online-payment-only policy)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'create_cod_order_atomic'
    ) THEN
        REVOKE ALL ON FUNCTION public.create_cod_order_atomic(
            UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
        ) FROM PUBLIC, anon, authenticated, service_role;
    END IF;
END;
$$;

COMMIT;

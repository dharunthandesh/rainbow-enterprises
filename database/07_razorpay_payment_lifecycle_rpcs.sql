-- ============================================================================
-- Rainbow Enterprises — Phase 4.4.2.1 Hardened Migration 07 (Atomic Razorpay
-- Payment Lifecycle, Reservation, Fencing Leases, Webhooks & Refund RPCs)
-- File: database/07_razorpay_payment_lifecycle_rpcs.sql
-- DO NOT EXECUTE WITHOUT EXPLICIT CLIENT / OPERATOR APPROVAL
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ────────────────────────────────────────────────────────────────────────────
-- INTERNAL HELPER: Restore active/consumed reservation cycle ONCE per cycle
-- Private to SECURITY DEFINER RPCs; direct execution revoked from all roles.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._restore_order_reservation_cycle_internal(
    p_order              public.orders,
    p_target_status      TEXT, -- 'released' | 'expired'
    p_expected_res_state TEXT, -- 'active' | 'consumed'
    p_actor_type         TEXT,
    p_actor_user_id      UUID,
    p_reason             TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_res_row         RECORD;
    v_product         public.products%ROWTYPE;
    v_restored_items  INTEGER := 0;
    v_missing_items   INTEGER := 0;
    v_coupon_restored BOOLEAN := false;
    v_now             TIMESTAMPTZ := pg_catalog.now();
BEGIN
    IF p_target_status NOT IN ('released', 'expired') THEN
        RAISE EXCEPTION 'INVALID_RESERVATION_TARGET: %', p_target_status;
    END IF;
    IF p_expected_res_state NOT IN ('active', 'consumed') THEN
        RAISE EXCEPTION 'INVALID_EXPECTED_RES_STATE: %', p_expected_res_state;
    END IF;

    IF p_order.reservation_status <> p_expected_res_state THEN
        RETURN pg_catalog.jsonb_build_object(
            'restored', false,
            'alreadySettledOrReleased', true,
            'reservationStatus', p_order.reservation_status,
            'restoredItems', 0,
            'missingItems', 0,
            'couponRestored', false
        );
    END IF;

    FOR v_res_row IN
        SELECT r.id, r.product_id, r.quantity
        FROM public.order_inventory_reservations r
        WHERE r.order_id = p_order.id
          AND r.reservation_cycle = p_order.reservation_cycle
          AND r.status = p_expected_res_state
        ORDER BY r.product_id ASC NULLS LAST, r.id ASC
        FOR UPDATE
    LOOP
        IF v_res_row.product_id IS NOT NULL THEN
            SELECT * INTO v_product
            FROM public.products
            WHERE id = v_res_row.product_id
            FOR UPDATE;

            IF FOUND THEN
                -- Restore exact quantity without reactivating inactive products
                UPDATE public.products
                SET stock = stock + v_res_row.quantity
                WHERE id = v_product.id;

                v_restored_items := v_restored_items + 1;
            ELSE
                v_missing_items := v_missing_items + 1;
            END IF;
        ELSE
            v_missing_items := v_missing_items + 1;
        END IF;

        UPDATE public.order_inventory_reservations
        SET status = p_target_status,
            restored_at = v_now
        WHERE id = v_res_row.id;
    END LOOP;

    IF p_order.coupon_id IS NOT NULL
       AND p_order.coupon_restored_cycle < p_order.reservation_cycle THEN
        PERFORM 1
        FROM public.coupons c
        WHERE c.id = p_order.coupon_id
        FOR UPDATE;

        IF FOUND THEN
            UPDATE public.coupons
            SET times_used = GREATEST(0, times_used - 1)
            WHERE id = p_order.coupon_id;
            v_coupon_restored := true;
        END IF;
    END IF;

    UPDATE public.orders
    SET reservation_status = p_target_status,
        reservation_released_at = v_now,
        coupon_restored_cycle = CASE
            WHEN p_order.coupon_id IS NOT NULL THEN p_order.reservation_cycle
            ELSE coupon_restored_cycle
        END
    WHERE id = p_order.id;

    INSERT INTO public.order_lifecycle_audit_logs (
        order_id, order_number, event_type, actor_type, actor_user_id, details
    ) VALUES (
        p_order.id,
        p_order.order_number,
        CASE WHEN p_target_status = 'expired' THEN 'reservation_expired' ELSE 'reservation_released' END,
        p_actor_type,
        p_actor_user_id,
        pg_catalog.jsonb_build_object(
            'cycle', p_order.reservation_cycle,
            'priorState', p_expected_res_state,
            'restoredItems', v_restored_items,
            'missingItems', v_missing_items,
            'couponRestored', v_coupon_restored,
            'reason', p_reason
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'restored', true,
        'alreadySettledOrReleased', false,
        'reservationStatus', p_target_status,
        'restoredItems', v_restored_items,
        'missingItems', v_missing_items,
        'couponRestored', v_coupon_restored
    );
END;
$$;

REVOKE ALL ON FUNCTION public._restore_order_reservation_cycle_internal(
    public.orders, TEXT, TEXT, TEXT, UUID, TEXT
) FROM PUBLIC, anon, authenticated, service_role;

-- ────────────────────────────────────────────────────────────────────────────
-- RPC 1: Create pending online order & atomically reserve inventory + coupon
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.create_pending_razorpay_order_atomic(
    p_order_id                 UUID,
    p_order_number             TEXT,
    p_user_id                  UUID,
    p_guest_session_hash       TEXT,
    p_customer_name            TEXT,
    p_customer_email           TEXT,
    p_customer_phone           TEXT,
    p_shipping_address         TEXT,
    p_shipping_city            TEXT,
    p_shipping_state           TEXT,
    p_shipping_zip_code        TEXT,
    p_coupon_code              TEXT,
    p_notes                    TEXT,
    p_items                    JSONB,
    p_reservation_ttl_seconds  INTEGER DEFAULT 900
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_existing_order    public.orders%ROWTYPE;
    v_existing_items    JSONB;
    v_existing_sig      JSONB;
    v_requested_sig     JSONB;
    v_raw_elem          JSONB;
    v_raw_pid           TEXT;
    v_raw_qty           TEXT;
    v_parsed_qty        INTEGER;
    v_agg_item          RECORD;
    v_product           public.products%ROWTYPE;
    v_coupon            public.coupons%ROWTYPE;
    v_order_number      TEXT := pg_catalog.btrim(COALESCE(p_order_number, ''));
    v_guest_hash        TEXT := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_guest_session_hash, ''))), '');
    v_customer_name     TEXT := pg_catalog.btrim(COALESCE(p_customer_name, ''));
    v_customer_email    TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_customer_email, '')));
    v_customer_phone    TEXT := pg_catalog.btrim(COALESCE(p_customer_phone, ''));
    v_shipping_address  TEXT := pg_catalog.btrim(COALESCE(p_shipping_address, ''));
    v_shipping_city     TEXT := pg_catalog.btrim(COALESCE(p_shipping_city, ''));
    v_shipping_state    TEXT := pg_catalog.btrim(COALESCE(p_shipping_state, ''));
    v_shipping_zip      TEXT := pg_catalog.btrim(COALESCE(p_shipping_zip_code, ''));
    v_normalized_coupon TEXT := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_coupon_code, ''))), '');
    v_notes             TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
    v_applied_coupon    TEXT := NULL;
    v_applied_coupon_id UUID := NULL;
    v_subtotal          NUMERIC(10, 2) := 0.00;
    v_shipping_cost     NUMERIC(10, 2) := 0.00;
    v_discount_amount   NUMERIC(10, 2) := 0.00;
    v_raw_discount      NUMERIC(10, 2) := 0.00;
    v_total_amount      NUMERIC(10, 2) := 0.00;
    v_amount_paise      BIGINT := 0;
    v_order_row         public.orders%ROWTYPE;
    v_created_items     JSONB := '[]'::JSONB;
    v_now               TIMESTAMPTZ := pg_catalog.now();
    v_res_expires_at    TIMESTAMPTZ;
    v_constraint_name   TEXT;
BEGIN
    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order request UUID is required.';
    END IF;
    IF p_user_id IS NULL THEN
        IF v_guest_hash IS NULL OR v_guest_hash !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION 'CHECKOUT_AUTH_REQUIRED: Valid guest session binding hash is required.';
        END IF;
    ELSIF v_guest_hash IS NOT NULL THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Authenticated order must not bind a guest session hash.';
    END IF;

    IF p_reservation_ttl_seconds IS NULL OR p_reservation_ttl_seconds < 300 OR p_reservation_ttl_seconds > 3600 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Reservation TTL must be between 300 and 3600 seconds.';
    END IF;
    IF pg_catalog.char_length(v_order_number) < 3 OR pg_catalog.char_length(v_order_number) > 36 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order number must be between 3 and 36 characters.';
    END IF;
    IF pg_catalog.char_length(v_customer_name) < 3 OR pg_catalog.char_length(v_customer_name) > 120 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Customer name must be between 3 and 120 characters.';
    END IF;
    IF pg_catalog.char_length(v_customer_email) < 5
       OR pg_catalog.char_length(v_customer_email) > 254
       OR v_customer_email !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]{2,}$' THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: A valid customer email address is required.';
    END IF;
    IF v_customer_phone !~ '^[6-9][0-9]{9}$' THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: A valid 10-digit Indian mobile number is required.';
    END IF;
    IF pg_catalog.char_length(v_shipping_address) < 10 OR pg_catalog.char_length(v_shipping_address) > 500 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Street address must be between 10 and 500 characters.';
    END IF;
    IF pg_catalog.char_length(v_shipping_city) < 2 OR pg_catalog.char_length(v_shipping_city) > 100 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: City must be between 2 and 100 characters.';
    END IF;
    IF pg_catalog.char_length(v_shipping_state) < 2 OR pg_catalog.char_length(v_shipping_state) > 100 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: State must be between 2 and 100 characters.';
    END IF;
    IF v_shipping_zip !~ '^[0-9]{6}$' THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Postal PIN code must be exactly 6 digits.';
    END IF;
    IF v_normalized_coupon IS NOT NULL AND pg_catalog.char_length(v_normalized_coupon) > 32 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Coupon code must be 32 characters or fewer.';
    END IF;
    IF v_notes IS NOT NULL AND pg_catalog.char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order notes must be 500 characters or fewer.';
    END IF;
    IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order must contain at least one item.';
    END IF;
    IF pg_catalog.jsonb_array_length(p_items) > 50 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order exceeds maximum allowed line items (50).';
    END IF;

    FOR v_raw_elem IN
        SELECT value FROM pg_catalog.jsonb_array_elements(p_items)
    LOOP
        IF pg_catalog.jsonb_typeof(v_raw_elem) <> 'object'
           OR NOT (v_raw_elem ? 'product_id')
           OR NOT (v_raw_elem ? 'quantity')
           OR pg_catalog.jsonb_typeof(v_raw_elem->'product_id') <> 'string'
           OR pg_catalog.jsonb_typeof(v_raw_elem->'quantity') <> 'number' THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Invalid order item structure.';
        END IF;

        v_raw_pid := pg_catalog.btrim(v_raw_elem->>'product_id');
        IF v_raw_pid !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Invalid SKU UUID format "%".', v_raw_pid;
        END IF;

        v_raw_qty := v_raw_elem->>'quantity';
        IF v_raw_qty !~ '^[0-9]{1,4}$' THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Quantity must be a positive whole number.';
        END IF;

        v_parsed_qty := v_raw_qty::INTEGER;
        IF v_parsed_qty < 1 OR v_parsed_qty > 100 THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Quantity for SKU % must be between 1 and 100.', v_raw_pid;
        END IF;
    END LOOP;

    SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object('product_id', agg.product_id, 'quantity', agg.quantity)
        ORDER BY agg.product_id ASC
    )
    INTO v_requested_sig
    FROM (
        SELECT
            (pg_catalog.btrim(elem->>'product_id'))::UUID AS product_id,
            pg_catalog.sum((elem->>'quantity')::INTEGER)::INTEGER AS quantity
        FROM pg_catalog.jsonb_array_elements(p_items) AS elem
        GROUP BY (pg_catalog.btrim(elem->>'product_id'))::UUID
    ) AS agg;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT * INTO v_existing_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing_order.user_id IS DISTINCT FROM p_user_id
           OR v_existing_order.guest_session_hash IS DISTINCT FROM v_guest_hash THEN
            RAISE EXCEPTION 'CHECKOUT_CONFLICT: Order request ID belongs to another caller identity.';
        END IF;

        SELECT COALESCE(
            pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object('product_id', oi.product_id, 'quantity', oi.quantity)
                ORDER BY oi.product_id ASC
            ),
            '[]'::JSONB
        )
        INTO v_existing_sig
        FROM public.order_items oi
        WHERE oi.order_id = v_existing_order.id;

        IF pg_catalog.btrim(v_existing_order.customer_name) IS DISTINCT FROM v_customer_name
           OR pg_catalog.lower(pg_catalog.btrim(v_existing_order.customer_email)) IS DISTINCT FROM v_customer_email
           OR pg_catalog.btrim(v_existing_order.customer_phone) IS DISTINCT FROM v_customer_phone
           OR pg_catalog.btrim(v_existing_order.shipping_address) IS DISTINCT FROM v_shipping_address
           OR pg_catalog.btrim(v_existing_order.shipping_city) IS DISTINCT FROM v_shipping_city
           OR pg_catalog.btrim(v_existing_order.shipping_state) IS DISTINCT FROM v_shipping_state
           OR pg_catalog.btrim(v_existing_order.shipping_zip_code) IS DISTINCT FROM v_shipping_zip
           OR v_existing_order.coupon_code IS DISTINCT FROM v_normalized_coupon
           OR NULLIF(pg_catalog.btrim(COALESCE(v_existing_order.notes, '')), '') IS DISTINCT FROM v_notes
           OR v_existing_sig IS DISTINCT FROM v_requested_sig THEN
            RAISE EXCEPTION 'CHECKOUT_CONFLICT: Order request ID was already used with different order details.';
        END IF;

        IF v_existing_order.status = 'Cancelled'
           OR v_existing_order.reservation_status IN ('expired', 'released') THEN
            RAISE EXCEPTION 'ORDER_RESERVATION_CLOSED: Order % is % and no longer active. Start a fresh checkout.', v_existing_order.order_number, v_existing_order.status;
        END IF;

        SELECT COALESCE(
            pg_catalog.jsonb_agg(pg_catalog.to_jsonb(oi) ORDER BY oi.created_at ASC),
            '[]'::JSONB
        )
        INTO v_existing_items
        FROM public.order_items oi
        WHERE oi.order_id = v_existing_order.id;

        IF p_user_id IS NULL THEN
            RETURN pg_catalog.jsonb_build_object(
                'deduplicated', true,
                'alreadyPaid', (v_existing_order.payment_status IN ('paid', 'partially_refunded', 'refunded')),
                'order', pg_catalog.jsonb_build_object(
                    'id', v_existing_order.id,
                    'order_number', v_existing_order.order_number,
                    'payment_method', v_existing_order.payment_method,
                    'payment_status', v_existing_order.payment_status,
                    'status', v_existing_order.status,
                    'currency', v_existing_order.currency,
                    'amount_paise', v_existing_order.amount_paise,
                    'subtotal', v_existing_order.subtotal,
                    'shipping_cost', v_existing_order.shipping_cost,
                    'discount_amount', v_existing_order.discount_amount,
                    'coupon_code', v_existing_order.coupon_code,
                    'total_amount', v_existing_order.total_amount,
                    'reservation_status', v_existing_order.reservation_status,
                    'reservation_expires_at', v_existing_order.reservation_expires_at,
                    'active_razorpay_order_id', v_existing_order.active_razorpay_order_id,
                    'created_at', v_existing_order.created_at
                ),
                'items', v_existing_items
            );
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', true,
            'alreadyPaid', (v_existing_order.payment_status IN ('paid', 'partially_refunded', 'refunded')),
            'order', pg_catalog.to_jsonb(v_existing_order),
            'items', v_existing_items
        );
    END IF;

    IF EXISTS (SELECT 1 FROM public.orders WHERE order_number = v_order_number) THEN
        RAISE EXCEPTION 'ORDER_NUMBER_CONFLICT: Order number "%" already exists.', v_order_number;
    END IF;

    -- Lock SKUs in deterministic ascending UUID order
    FOR v_agg_item IN
        SELECT
            (elem->>'product_id')::UUID AS product_id,
            (elem->>'quantity')::INTEGER AS quantity
        FROM pg_catalog.jsonb_array_elements(v_requested_sig) AS elem
        ORDER BY (elem->>'product_id')::UUID ASC
    LOOP
        IF v_agg_item.quantity > 100 THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Combined quantity for SKU % cannot exceed 100.', v_agg_item.product_id;
        END IF;

        SELECT * INTO v_product
        FROM public.products
        WHERE id = v_agg_item.product_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Product % was not found.', v_agg_item.product_id;
        END IF;
        IF v_product.is_active IS DISTINCT FROM true THEN
            RAISE EXCEPTION 'PRODUCT_INACTIVE: % (%) is currently unavailable.', v_product.name, COALESCE(v_product.weight, '');
        END IF;
        IF v_product.stock < v_agg_item.quantity THEN
            RAISE EXCEPTION 'INSUFFICIENT_STOCK: Only % unit(s) available for % (%).', v_product.stock, v_product.name, COALESCE(v_product.weight, '');
        END IF;

        UPDATE public.products
        SET stock = stock - v_agg_item.quantity
        WHERE id = v_product.id;

        v_subtotal := pg_catalog.round(v_subtotal + (v_product.price * v_agg_item.quantity), 2);
    END LOOP;

    v_shipping_cost := CASE WHEN v_subtotal >= 500.00 THEN 0.00 ELSE 50.00 END;

    IF v_normalized_coupon IS NOT NULL THEN
        SELECT * INTO v_coupon
        FROM public.coupons
        WHERE code = v_normalized_coupon
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'COUPON_INVALID: Invalid coupon code "%".', v_normalized_coupon;
        END IF;
        IF v_coupon.is_active IS DISTINCT FROM true THEN
            RAISE EXCEPTION 'COUPON_INVALID: Coupon "%" is currently inactive.', v_coupon.code;
        END IF;
        IF v_coupon.starts_at IS NOT NULL AND v_coupon.starts_at > v_now THEN
            RAISE EXCEPTION 'COUPON_INVALID: Coupon "%" is not active yet.', v_coupon.code;
        END IF;
        IF v_coupon.expires_at IS NOT NULL AND v_coupon.expires_at <= v_now THEN
            RAISE EXCEPTION 'COUPON_INVALID: Coupon "%" has expired.', v_coupon.code;
        END IF;
        IF v_coupon.usage_limit IS NOT NULL AND v_coupon.times_used >= v_coupon.usage_limit THEN
            RAISE EXCEPTION 'COUPON_INVALID: Coupon "%" has reached its usage limit.', v_coupon.code;
        END IF;
        IF v_subtotal < COALESCE(v_coupon.min_order_amount, 0.00) THEN
            RAISE EXCEPTION 'COUPON_INVALID: Minimum order amount of ₹% is required for coupon "%".', v_coupon.min_order_amount, v_coupon.code;
        END IF;

        IF v_coupon.discount_type = 'percentage' THEN
            v_raw_discount := pg_catalog.round((v_subtotal * v_coupon.discount_value) / 100.00, 2);
        ELSE
            v_raw_discount := pg_catalog.round(v_coupon.discount_value, 2);
        END IF;

        IF v_coupon.max_discount_amount IS NOT NULL AND v_coupon.max_discount_amount > 0 THEN
            v_raw_discount := LEAST(v_raw_discount, pg_catalog.round(v_coupon.max_discount_amount, 2));
        END IF;

        v_discount_amount := GREATEST(0.00, LEAST(v_raw_discount, v_subtotal));
        v_applied_coupon := v_coupon.code;
        v_applied_coupon_id := v_coupon.id;

        UPDATE public.coupons
        SET times_used = times_used + 1
        WHERE id = v_coupon.id;
    END IF;

    v_total_amount := GREATEST(0.00, pg_catalog.round(v_subtotal + v_shipping_cost - v_discount_amount, 2));
    v_amount_paise := (v_total_amount * 100)::BIGINT;
    IF v_amount_paise < 100 OR v_amount_paise > 1000000000 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order payable amount (% paise) is outside valid INR Razorpay bounds.', v_amount_paise;
    END IF;

    v_res_expires_at := v_now + pg_catalog.make_interval(secs => p_reservation_ttl_seconds);

    BEGIN
        INSERT INTO public.orders (
            id, order_number, user_id, guest_session_hash,
            customer_name, customer_email, customer_phone,
            shipping_address, shipping_city, shipping_state, shipping_zip_code,
            payment_method, payment_status, status,
            currency, amount_paise, subtotal, shipping_cost, discount_amount,
            coupon_code, coupon_id, total_amount, notes,
            reservation_status, reservation_cycle, reservation_expires_at,
            gateway_order_state
        ) VALUES (
            p_order_id, v_order_number, p_user_id, v_guest_hash,
            v_customer_name, v_customer_email, v_customer_phone,
            v_shipping_address, v_shipping_city, v_shipping_state, v_shipping_zip,
            'razorpay', 'pending', 'New',
            'INR', v_amount_paise, v_subtotal, v_shipping_cost, v_discount_amount,
            v_applied_coupon, v_applied_coupon_id, v_total_amount, v_notes,
            'active', 1, v_res_expires_at,
            'unclaimed'
        )
        RETURNING * INTO v_order_row;
    EXCEPTION
        WHEN unique_violation THEN
            GET STACKED DIAGNOSTICS v_constraint_name = CONSTRAINT_NAME;
            IF v_constraint_name ILIKE '%order_number%' THEN
                RAISE EXCEPTION 'ORDER_NUMBER_CONFLICT: Order number "%" collided.', v_order_number;
            END IF;
            RAISE EXCEPTION 'CHECKOUT_CONFLICT: Duplicate order request ID.';
    END;

    INSERT INTO public.order_items (
        order_id, product_id, product_name, product_price, quantity, weight
    )
    SELECT
        v_order_row.id, p.id, p.name, p.price, req.quantity, p.weight
    FROM (
        SELECT
            (elem->>'product_id')::UUID AS product_id,
            (elem->>'quantity')::INTEGER AS quantity
        FROM pg_catalog.jsonb_array_elements(v_requested_sig) AS elem
    ) AS req
    JOIN public.products p ON p.id = req.product_id;

    INSERT INTO public.order_inventory_reservations (
        order_id, reservation_cycle, product_id, quantity, status, expires_at
    )
    SELECT
        v_order_row.id, 1,
        (elem->>'product_id')::UUID, (elem->>'quantity')::INTEGER,
        'active', v_res_expires_at
    FROM pg_catalog.jsonb_array_elements(v_requested_sig) AS elem;

    INSERT INTO public.order_lifecycle_audit_logs (
        order_id, order_number, event_type, actor_type, actor_user_id, details
    ) VALUES (
        v_order_row.id, v_order_row.order_number, 'pending_order_reserved',
        CASE WHEN p_user_id IS NULL THEN 'guest' ELSE 'customer' END,
        p_user_id,
        pg_catalog.jsonb_build_object(
            'amountPaise', v_amount_paise, 'currency', 'INR',
            'reservationExpiresAt', v_res_expires_at, 'couponId', v_applied_coupon_id
        )
    );

    SELECT COALESCE(
        pg_catalog.jsonb_agg(pg_catalog.to_jsonb(oi) ORDER BY oi.created_at ASC),
        '[]'::JSONB
    )
    INTO v_created_items
    FROM public.order_items oi
    WHERE oi.order_id = v_order_row.id;

    IF p_user_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', false,
            'alreadyPaid', false,
            'order', pg_catalog.jsonb_build_object(
                'id', v_order_row.id,
                'order_number', v_order_row.order_number,
                'payment_method', v_order_row.payment_method,
                'payment_status', v_order_row.payment_status,
                'status', v_order_row.status,
                'currency', v_order_row.currency,
                'amount_paise', v_order_row.amount_paise,
                'subtotal', v_order_row.subtotal,
                'shipping_cost', v_order_row.shipping_cost,
                'discount_amount', v_order_row.discount_amount,
                'coupon_code', v_order_row.coupon_code,
                'total_amount', v_order_row.total_amount,
                'reservation_status', v_order_row.reservation_status,
                'reservation_expires_at', v_order_row.reservation_expires_at,
                'created_at', v_order_row.created_at
            ),
            'items', v_created_items
        );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'deduplicated', false,
        'alreadyPaid', false,
        'order', pg_catalog.to_jsonb(v_order_row),
        'items', v_created_items
    );
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- RPC 2: Claim or reconcile Razorpay gateway creation lease (with fencing_token)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.claim_razorpay_order_lease_atomic(
    p_order_id            UUID,
    p_user_id             UUID DEFAULT NULL,
    p_guest_session_hash  TEXT DEFAULT NULL,
    p_lease_ttl_seconds   INTEGER DEFAULT 25
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_order             public.orders%ROWTYPE;
    v_active_created    public.razorpay_order_attempts%ROWTYPE;
    v_inflight          public.razorpay_order_attempts%ROWTYPE;
    v_ambiguous         public.razorpay_order_attempts%ROWTYPE;
    v_guest_hash        TEXT := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_guest_session_hash, ''))), '');
    v_next_attempt_no   INTEGER;
    v_receipt           TEXT;
    v_lease_token       UUID := gen_random_uuid();
    v_fencing_token     BIGINT;
    v_lease_expires_at  TIMESTAMPTZ;
    v_new_attempt_id    UUID;
    v_now               TIMESTAMPTZ := pg_catalog.now();
BEGIN
    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order ID is required.';
    END IF;
    IF p_lease_ttl_seconds IS NULL OR p_lease_ttl_seconds < 5 OR p_lease_ttl_seconds > 120 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Lease TTL must be between 5 and 120 seconds.';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT * INTO v_order
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Order was not found.';
    END IF;
    IF v_order.user_id IS DISTINCT FROM p_user_id
       OR v_order.guest_session_hash IS DISTINCT FROM v_guest_hash THEN
        RAISE EXCEPTION 'ORDER_FORBIDDEN: Caller does not own this order.';
    END IF;
    IF v_order.payment_status IN ('paid', 'partially_refunded', 'refunded') THEN
        RETURN pg_catalog.jsonb_build_object('action', 'ALREADY_PAID', 'orderId', v_order.id);
    END IF;
    IF v_order.status = 'Cancelled' OR v_order.reservation_status <> 'active' THEN
        RAISE EXCEPTION 'ORDER_RESERVATION_CLOSED: Order reservation is not active.';
    END IF;
    IF v_order.reservation_expires_at IS NOT NULL AND v_order.reservation_expires_at <= v_now THEN
        RAISE EXCEPTION 'ORDER_RESERVATION_EXPIRED: Payment window has expired.';
    END IF;

    -- 1. Reuse active created Razorpay order
    SELECT * INTO v_active_created
    FROM public.razorpay_order_attempts
    WHERE order_id = p_order_id
      AND status = 'created'
      AND is_active = true
    LIMIT 1;

    IF FOUND AND v_active_created.razorpay_order_id IS NOT NULL THEN
        RETURN pg_catalog.jsonb_build_object(
            'action', 'REUSE_CREATED',
            'attemptId', v_active_created.id,
            'razorpayOrderId', v_active_created.razorpay_order_id,
            'receipt', v_active_created.receipt,
            'amountPaise', v_active_created.amount_paise,
            'currency', v_active_created.currency,
            'reservationExpiresAt', v_order.reservation_expires_at
        );
    END IF;

    v_lease_expires_at := v_now + pg_catalog.make_interval(secs => p_lease_ttl_seconds);

    -- 2. Inspect active or expired creating/reconciling lease
    SELECT * INTO v_inflight
    FROM public.razorpay_order_attempts
    WHERE order_id = p_order_id
      AND status IN ('creating', 'reconciling')
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
        IF v_inflight.lease_expires_at > v_now THEN
            RETURN pg_catalog.jsonb_build_object(
                'action', 'IN_FLIGHT',
                'retryAfterSeconds', GREATEST(1, pg_catalog.ceil(EXTRACT(EPOCH FROM (v_inflight.lease_expires_at - v_now)))::INTEGER)
            );
        END IF;

        -- Expired lease ALWAYS transitions into reconciliation with a strictly incremented fencing token
        v_fencing_token := v_inflight.fencing_token + 1;
        UPDATE public.razorpay_order_attempts
        SET status = 'reconciling',
            fencing_token = v_fencing_token,
            lease_token = v_lease_token,
            lease_expires_at = v_lease_expires_at,
            reconcile_count = reconcile_count + 1,
            last_reconciled_at = v_now
        WHERE id = v_inflight.id;

        PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);
        UPDATE public.orders
        SET gateway_order_state = 'ambiguous'
        WHERE id = v_order.id;
        PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);

        RETURN pg_catalog.jsonb_build_object(
            'action', 'RECONCILE_AT_GATEWAY',
            'attemptId', v_inflight.id,
            'fencingToken', v_fencing_token,
            'leaseToken', v_lease_token,
            'receipt', v_inflight.receipt,
            'amountPaise', v_inflight.amount_paise,
            'currency', v_inflight.currency,
            'reconcileCount', v_inflight.reconcile_count + 1,
            'internalOrderId', v_order.id,
            'orderNumber', v_order.order_number
        );
    END IF;

    -- 3. Ambiguous or absent-after-ambiguous attempts MUST only reconcile (respecting 15s cooldown).
    -- An empty gateway lookup never automatically authorizes another POST /v1/orders creation;
    -- only definitive pre-expiry 'failed_terminal' or explicit operator resolution permits retry.
    SELECT * INTO v_ambiguous
    FROM public.razorpay_order_attempts
    WHERE order_id = p_order_id
      AND status IN ('ambiguous', 'reconciled_absent')
    ORDER BY attempt_number DESC
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
        IF v_ambiguous.status = 'reconciled_absent'
           AND v_ambiguous.last_reconciled_at IS NOT NULL
           AND v_ambiguous.last_reconciled_at + INTERVAL '15 seconds' > v_now THEN
            RETURN pg_catalog.jsonb_build_object(
                'action', 'RECONCILE_COOLDOWN',
                'attemptId', v_ambiguous.id,
                'receipt', v_ambiguous.receipt,
                'retryAfterSeconds', GREATEST(1, pg_catalog.ceil(EXTRACT(EPOCH FROM ((v_ambiguous.last_reconciled_at + INTERVAL '15 seconds') - v_now)))::INTEGER)
            );
        END IF;

        v_fencing_token := v_ambiguous.fencing_token + 1;
        UPDATE public.razorpay_order_attempts
        SET status = 'reconciling',
            fencing_token = v_fencing_token,
            lease_token = v_lease_token,
            lease_expires_at = v_lease_expires_at,
            reconcile_count = reconcile_count + 1,
            last_reconciled_at = v_now
        WHERE id = v_ambiguous.id;

        RETURN pg_catalog.jsonb_build_object(
            'action', 'RECONCILE_AT_GATEWAY',
            'attemptId', v_ambiguous.id,
            'fencingToken', v_fencing_token,
            'leaseToken', v_lease_token,
            'receipt', v_ambiguous.receipt,
            'amountPaise', v_ambiguous.amount_paise,
            'currency', v_ambiguous.currency,
            'reconcileCount', v_ambiguous.reconcile_count + 1,
            'internalOrderId', v_order.id,
            'orderNumber', v_order.order_number
        );
    END IF;

    -- 4. Claim fresh gateway creation lease
    SELECT COALESCE(MAX(attempt_number), 0) + 1
    INTO v_next_attempt_no
    FROM public.razorpay_order_attempts
    WHERE order_id = p_order_id;

    IF v_next_attempt_no = 1 THEN
        v_receipt := v_order.order_number;
    ELSE
        v_receipt := pg_catalog.left(v_order.order_number, 33) || '-A' || v_next_attempt_no::TEXT;
    END IF;

    v_fencing_token := 1;
    INSERT INTO public.razorpay_order_attempts (
        order_id, attempt_number, receipt, amount_paise, currency,
        status, is_active, fencing_token, lease_token, lease_expires_at
    ) VALUES (
        v_order.id, v_next_attempt_no, v_receipt, v_order.amount_paise, 'INR',
        'creating', true, v_fencing_token, v_lease_token, v_lease_expires_at
    )
    RETURNING id INTO v_new_attempt_id;

    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);
    UPDATE public.orders
    SET gateway_order_state = 'creating'
    WHERE id = v_order.id;
    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);

    RETURN pg_catalog.jsonb_build_object(
        'action', 'CREATE_AT_GATEWAY',
        'attemptId', v_new_attempt_id,
        'fencingToken', v_fencing_token,
        'leaseToken', v_lease_token,
        'receipt', v_receipt,
        'amountPaise', v_order.amount_paise,
        'currency', 'INR',
        'internalOrderId', v_order.id,
        'orderNumber', v_order.order_number,
        'reservationExpiresAt', v_order.reservation_expires_at
    );
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- RPC 3: Persist Razorpay gateway order result with strict fencing enforcement
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.complete_razorpay_order_lease_atomic(
    p_order_id          UUID,
    p_attempt_id        UUID,
    p_fencing_token     BIGINT,
    p_lease_token       UUID,
    p_outcome           TEXT, -- 'created' | 'ambiguous' | 'failed_terminal' | 'reconciled_absent'
    p_razorpay_order_id TEXT DEFAULT NULL,
    p_amount_paise      BIGINT DEFAULT NULL,
    p_currency          TEXT DEFAULT NULL,
    p_error_code        TEXT DEFAULT NULL,
    p_error_description TEXT DEFAULT NULL,
    p_gateway_response  JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_order   public.orders%ROWTYPE;
    v_attempt public.razorpay_order_attempts%ROWTYPE;
    v_now     TIMESTAMPTZ := pg_catalog.now();
BEGIN
    IF p_order_id IS NULL OR p_attempt_id IS NULL OR p_lease_token IS NULL OR p_fencing_token IS NULL THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order ID, attempt ID, lease token, and fencing token are required.';
    END IF;
    IF p_outcome IS NULL OR p_outcome NOT IN ('created', 'ambiguous', 'failed_terminal', 'reconciled_absent') THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Invalid lease completion outcome "%".', p_outcome;
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Order was not found.';
    END IF;

    SELECT * INTO v_attempt
    FROM public.razorpay_order_attempts
    WHERE id = p_attempt_id AND order_id = p_order_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'LEASE_NOT_FOUND: Gateway order attempt was not found.';
    END IF;

    -- Reject stale / split-brain completions via lease_token + monotonic fencing_token
    IF v_attempt.status NOT IN ('creating', 'reconciling')
       OR v_attempt.lease_token IS DISTINCT FROM p_lease_token
       OR v_attempt.fencing_token IS DISTINCT FROM p_fencing_token THEN
        RAISE EXCEPTION 'LEASE_CONFLICT: Stale gateway lease or fencing token (attempt %, expected %, got %).',
            v_attempt.id, v_attempt.fencing_token, p_fencing_token;
    END IF;

    -- Reject expired lease from claiming clean terminal failure (force reconciliation)
    IF p_outcome IN ('failed_terminal', 'reconciled_absent')
       AND v_attempt.lease_expires_at IS NOT NULL
       AND v_attempt.lease_expires_at <= v_now THEN
        RAISE EXCEPTION 'LEASE_EXPIRED: Expired gateway lease cannot declare non-creation without fresh reconciliation.';
    END IF;

    -- An ambiguous / reconciling attempt must NEVER self-classify as failed_terminal
    -- without explicit operator resolution (use 'reconciled_absent' instead).
    IF p_outcome = 'failed_terminal' AND v_attempt.status = 'reconciling' THEN
        RAISE EXCEPTION 'LEASE_AMBIGUOUS_CLASSIFICATION: A reconciling attempt cannot be marked failed_terminal; mark reconciled_absent instead.';
    END IF;

    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);

    IF p_outcome = 'created' THEN
        IF p_razorpay_order_id IS NULL OR p_razorpay_order_id !~ '^order_[A-Za-z0-9]{6,64}$' THEN
            RAISE EXCEPTION 'GATEWAY_VALIDATION: Invalid Razorpay order ID.';
        END IF;
        IF p_currency IS NULL OR p_currency IS DISTINCT FROM 'INR'
           OR p_amount_paise IS NULL OR p_amount_paise IS DISTINCT FROM v_order.amount_paise THEN
            RAISE EXCEPTION 'GATEWAY_MISMATCH: Gateway order amount/currency does not match order snapshot.';
        END IF;

        UPDATE public.razorpay_order_attempts
        SET razorpay_order_id = p_razorpay_order_id,
            status = 'created',
            is_active = true,
            lease_expires_at = NULL,
            error_code = NULL,
            error_description = NULL,
            gateway_response = p_gateway_response
        WHERE id = v_attempt.id;

        UPDATE public.orders
        SET gateway_order_state = 'created',
            active_razorpay_order_id = p_razorpay_order_id
        WHERE id = v_order.id;

        PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);

        INSERT INTO public.payment_transactions (
            order_id, order_number, user_id, gateway,
            razorpay_order_id, amount, amount_paise, currency,
            status, attempt_number, gateway_response
        ) VALUES (
            v_order.id, v_order.order_number, v_order.user_id, 'razorpay',
            p_razorpay_order_id, v_order.total_amount, v_order.amount_paise, 'INR',
            'created', v_attempt.attempt_number, p_gateway_response
        )
        ON CONFLICT (razorpay_order_id) WHERE razorpay_order_id IS NOT NULL AND razorpay_payment_id IS NULL
        DO NOTHING;

        INSERT INTO public.order_lifecycle_audit_logs (
            order_id, order_number, event_type, actor_type, actor_user_id, details
        ) VALUES (
            v_order.id, v_order.order_number, 'gateway_order_created', 'system', v_order.user_id,
            pg_catalog.jsonb_build_object('razorpayOrderId', p_razorpay_order_id, 'attemptNo', v_attempt.attempt_number)
        );

        RETURN pg_catalog.jsonb_build_object(
            'status', 'created', 'razorpayOrderId', p_razorpay_order_id,
            'amountPaise', v_order.amount_paise, 'currency', 'INR', 'receipt', v_attempt.receipt
        );
    ELSIF p_outcome = 'ambiguous' THEN
        UPDATE public.razorpay_order_attempts
        SET status = 'ambiguous', lease_expires_at = NULL,
            error_code = p_error_code, error_description = p_error_description, gateway_response = p_gateway_response
        WHERE id = v_attempt.id;

        UPDATE public.orders SET gateway_order_state = 'ambiguous' WHERE id = v_order.id;
        PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);
        RETURN pg_catalog.jsonb_build_object('status', 'ambiguous', 'receipt', v_attempt.receipt);
    ELSIF p_outcome = 'reconciled_absent' THEN
        UPDATE public.razorpay_order_attempts
        SET status = 'reconciled_absent',
            lease_expires_at = NULL,
            last_reconciled_at = v_now,
            error_code = p_error_code,
            error_description = p_error_description,
            gateway_response = p_gateway_response
        WHERE id = v_attempt.id;

        UPDATE public.orders SET gateway_order_state = 'ambiguous' WHERE id = v_order.id;
        PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);
        RETURN pg_catalog.jsonb_build_object('status', 'reconciled_absent', 'receipt', v_attempt.receipt);
    ELSE
        -- 'failed_terminal': definitive gateway rejection on original 'creating' attempt before expiry
        UPDATE public.razorpay_order_attempts
        SET status = 'failed_terminal', is_active = false, lease_expires_at = NULL,
            error_code = p_error_code, error_description = p_error_description, gateway_response = p_gateway_response
        WHERE id = v_attempt.id;

        UPDATE public.orders SET gateway_order_state = 'unclaimed' WHERE id = v_order.id;
        PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);
        RETURN pg_catalog.jsonb_build_object('status', 'failed_terminal', 'receipt', v_attempt.receipt);
    END IF;
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- RPC 4: Finalize verified payment (checkout verify, webhooks, reconciler)
-- Enforces explicit-cancellation vs expiry rules, late capture safety,
-- webhook deduplication + hash verification, and excess-capture accounting.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.finalize_razorpay_payment_atomic(
    p_order_id            UUID DEFAULT NULL,
    p_receipt             TEXT DEFAULT NULL,
    p_razorpay_order_id   TEXT DEFAULT NULL,
    p_razorpay_payment_id TEXT DEFAULT NULL,
    p_razorpay_signature  TEXT DEFAULT NULL,
    p_amount_paise        BIGINT DEFAULT NULL,
    p_currency            TEXT DEFAULT 'INR',
    p_gateway_status      TEXT DEFAULT NULL, -- 'authorized' | 'captured' | 'failed'
    p_payment_method      TEXT DEFAULT NULL,
    p_verification_source TEXT DEFAULT 'checkout_verify',
    p_signature_verified  BOOLEAN DEFAULT false,
    p_webhook_event_id    TEXT DEFAULT NULL,
    p_webhook_event_type  TEXT DEFAULT NULL,
    p_payload_sha256      TEXT DEFAULT NULL,
    p_error_code          TEXT DEFAULT NULL,
    p_error_description   TEXT DEFAULT NULL,
    p_gateway_response    JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_order              public.orders%ROWTYPE;
    v_attempt            public.razorpay_order_attempts%ROWTYPE;
    v_existing_tx        public.payment_transactions%ROWTYPE;
    v_primary_tx         public.payment_transactions%ROWTYPE;
    v_existing_wh        public.payment_webhook_events%ROWTYPE;
    v_resolved_order_id  UUID := p_order_id;
    v_clean_receipt      TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_receipt, '')), '');
    v_now                TIMESTAMPTZ := pg_catalog.now();
    v_item_rec           RECORD;
    v_product            public.products%ROWTYPE;
    v_coupon             public.coupons%ROWTYPE;
    v_recovery_ok        BOOLEAN := true;
    v_conflict_reason    TEXT := NULL;
    v_new_cycle          INTEGER;
    v_amount_rupees      NUMERIC(10, 2);
BEGIN
    IF p_razorpay_order_id IS NULL OR p_razorpay_order_id !~ '^order_[A-Za-z0-9]{6,64}$' THEN
        RAISE EXCEPTION 'PAYMENT_VALIDATION: Valid razorpay_order_id is required.';
    END IF;
    IF p_razorpay_payment_id IS NULL OR p_razorpay_payment_id !~ '^pay_[A-Za-z0-9]{6,64}$' THEN
        RAISE EXCEPTION 'PAYMENT_VALIDATION: Valid razorpay_payment_id is required.';
    END IF;
    IF p_gateway_status IS NULL OR p_gateway_status NOT IN ('authorized', 'captured', 'failed') THEN
        RAISE EXCEPTION 'PAYMENT_VALIDATION: Invalid gateway status "%".', p_gateway_status;
    END IF;
    IF p_verification_source IS NULL OR p_verification_source NOT IN ('checkout_verify', 'webhook', 'reconcile_poll') THEN
        RAISE EXCEPTION 'PAYMENT_VALIDATION: Invalid verification source "%".', p_verification_source;
    END IF;
    IF p_currency IS DISTINCT FROM 'INR' THEN
        RAISE EXCEPTION 'PAYMENT_CURRENCY_MISMATCH: Expected INR, got "%".', p_currency;
    END IF;
    IF p_gateway_status IN ('authorized', 'captured') AND p_amount_paise IS NULL THEN
        RAISE EXCEPTION 'PAYMENT_AMOUNT_MISMATCH: Explicit positive integer paise amount is required for % payments.', p_gateway_status;
    END IF;
    IF p_amount_paise IS NOT NULL AND (p_amount_paise < 100 OR p_amount_paise > 1000000000) THEN
        RAISE EXCEPTION 'PAYMENT_AMOUNT_MISMATCH: Integer paise amount % is outside valid INR bounds.', p_amount_paise;
    END IF;
    IF p_gateway_status = 'captured' AND p_signature_verified IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'PAYMENT_SECURITY: Captured payments require verified signature and gateway confirmation.';
    END IF;

    -- 1. Webhook event deduplication & payload-hash consistency
    IF p_webhook_event_id IS NOT NULL THEN
        IF p_payload_sha256 IS NULL OR p_payload_sha256 !~ '^[0-9a-fA-F]{64}$' THEN
            RAISE EXCEPTION 'WEBHOOK_VALIDATION: Valid payload SHA-256 hash is required.';
        END IF;

        SELECT * INTO v_existing_wh
        FROM public.payment_webhook_events
        WHERE event_id = p_webhook_event_id
        FOR UPDATE;

        IF FOUND THEN
            IF v_existing_wh.payload_sha256 IS DISTINCT FROM pg_catalog.lower(p_payload_sha256) THEN
                RAISE EXCEPTION 'WEBHOOK_PAYLOAD_CONFLICT: Event ID "%" received with mismatched payload hash.', p_webhook_event_id;
            END IF;
            IF v_existing_wh.processing_status IN ('processed', 'ignored_duplicate') THEN
                RETURN pg_catalog.jsonb_build_object(
                    'deduplicated', true,
                    'outcome', 'WEBHOOK_EVENT_ALREADY_PROCESSED',
                    'webhookEventId', p_webhook_event_id
                );
            END IF;
            UPDATE public.payment_webhook_events
            SET processing_status = 'processing',
                received_at = v_now
            WHERE event_id = p_webhook_event_id;
        ELSE
            INSERT INTO public.payment_webhook_events (
                event_id, event_type, razorpay_order_id, razorpay_payment_id,
                payload_sha256, processing_status
            ) VALUES (
                p_webhook_event_id, COALESCE(p_webhook_event_type, 'unknown'),
                p_razorpay_order_id, p_razorpay_payment_id, pg_catalog.lower(p_payload_sha256), 'processing'
            );
        END IF;
    END IF;

    -- 2. Read-only order resolution (NO FOR UPDATE locks taken prior to advisory lock)
    SELECT * INTO v_attempt
    FROM public.razorpay_order_attempts
    WHERE razorpay_order_id = p_razorpay_order_id
    LIMIT 1;

    IF FOUND THEN
        IF v_resolved_order_id IS NOT NULL AND v_resolved_order_id IS DISTINCT FROM v_attempt.order_id THEN
            RAISE EXCEPTION 'PAYMENT_MISMATCH: Gateway order belongs to a different internal order.';
        END IF;
        IF v_clean_receipt IS NOT NULL AND v_attempt.receipt IS DISTINCT FROM v_clean_receipt THEN
            RAISE EXCEPTION 'PAYMENT_RECEIPT_MISMATCH: Gateway receipt "%" does not match attempt receipt "%".', v_clean_receipt, v_attempt.receipt;
        END IF;
        v_resolved_order_id := v_attempt.order_id;
    ELSE
        -- Only match via exact receipt on a known gateway attempt or order_number;
        -- never attach unknown gateway order IDs to unrelated/newer attempts.
        IF v_clean_receipt IS NOT NULL THEN
            SELECT a.order_id INTO v_resolved_order_id
            FROM public.razorpay_order_attempts a
            WHERE a.receipt = v_clean_receipt
            LIMIT 1;

            IF v_resolved_order_id IS NULL THEN
                SELECT o.id INTO v_resolved_order_id
                FROM public.orders o
                WHERE o.order_number = v_clean_receipt
                LIMIT 1;
            END IF;
        END IF;

        IF v_resolved_order_id IS NULL AND p_order_id IS NULL THEN
            SELECT id INTO v_resolved_order_id
            FROM public.orders
            WHERE active_razorpay_order_id = p_razorpay_order_id
            LIMIT 1;
        END IF;
    END IF;

    IF v_resolved_order_id IS NULL THEN
        IF p_webhook_event_id IS NOT NULL THEN
            UPDATE public.payment_webhook_events
            SET processing_status = 'unmatched_order',
                processing_note = 'Unknown razorpay_order_id/receipt; requires manual reconciliation',
                processed_at = v_now
            WHERE event_id = p_webhook_event_id;
            RETURN pg_catalog.jsonb_build_object(
                'deduplicated', false,
                'outcome', 'UNMATCHED_GATEWAY_ORDER',
                'webhookEventId', p_webhook_event_id
            );
        END IF;
        RAISE EXCEPTION 'ORDER_NOT_FOUND: No internal order found for Razorpay order "%".', p_razorpay_order_id;
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_resolved_order_id::TEXT, 0));

    SELECT * INTO v_order FROM public.orders WHERE id = v_resolved_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Order was not found.';
    END IF;

    -- 3. Validate INR currency, paise amount, receipt binding, and gateway attempt binding
    IF p_currency IS DISTINCT FROM 'INR' THEN
        RAISE EXCEPTION 'PAYMENT_CURRENCY_MISMATCH: Expected INR, got "%".', p_currency;
    END IF;
    IF p_gateway_status IN ('authorized', 'captured') AND p_amount_paise IS DISTINCT FROM v_order.amount_paise THEN
        RAISE EXCEPTION 'PAYMENT_AMOUNT_MISMATCH: Expected % paise, got % paise.', v_order.amount_paise, p_amount_paise;
    END IF;

    IF v_attempt.id IS NOT NULL THEN
        -- Re-lock matched gateway attempt in canonical order
        SELECT * INTO v_attempt
        FROM public.razorpay_order_attempts
        WHERE id = v_attempt.id
        FOR UPDATE;

        IF v_attempt.amount_paise IS DISTINCT FROM v_order.amount_paise
           OR v_attempt.currency IS DISTINCT FROM 'INR' THEN
            RAISE EXCEPTION 'PAYMENT_MISMATCH: Attempt amount/currency does not match internal order snapshot.';
        END IF;
    ELSE
        -- Promote an unpersisted gateway lease ONLY if exact receipt matches and no razorpay_order_id is bound yet
        IF v_clean_receipt IS NOT NULL THEN
            SELECT * INTO v_attempt
            FROM public.razorpay_order_attempts
            WHERE order_id = v_order.id
              AND receipt = v_clean_receipt
              AND razorpay_order_id IS NULL
              AND status IN ('creating', 'reconciling', 'ambiguous', 'reconciled_absent')
              AND amount_paise = v_order.amount_paise
            LIMIT 1
            FOR UPDATE;
        END IF;

        IF v_attempt.id IS NOT NULL THEN
            PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);
            UPDATE public.razorpay_order_attempts
            SET razorpay_order_id = p_razorpay_order_id,
                status = 'created',
                is_active = true,
                lease_expires_at = NULL
            WHERE id = v_attempt.id;

            UPDATE public.orders
            SET active_razorpay_order_id = COALESCE(active_razorpay_order_id, p_razorpay_order_id),
                gateway_order_state = 'created'
            WHERE id = v_order.id;
            PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);
        ELSE
            -- Unknown gateway order ID cannot be attached silently to unrelated/newer attempts
            IF p_webhook_event_id IS NOT NULL THEN
                UPDATE public.payment_webhook_events
                SET processing_status = 'unmatched_order',
                    processing_note = 'Unrecognized razorpay_order_id cannot bind without exact matching attempt receipt',
                    processed_at = v_now
                WHERE event_id = p_webhook_event_id;
                RETURN pg_catalog.jsonb_build_object(
                    'deduplicated', false,
                    'outcome', 'UNMATCHED_GATEWAY_ORDER',
                    'webhookEventId', p_webhook_event_id
                );
            END IF;
            RAISE EXCEPTION 'PAYMENT_MISMATCH: Razorpay order "%" is not bound to any active attempt for order %.', p_razorpay_order_id, v_order.order_number;
        END IF;
    END IF;

    v_amount_rupees := pg_catalog.round(COALESCE(p_amount_paise, v_order.amount_paise)::NUMERIC / 100.00, 2);

    SELECT * INTO v_existing_tx
    FROM public.payment_transactions
    WHERE razorpay_payment_id = p_razorpay_payment_id
    FOR UPDATE;

    IF FOUND AND (
        v_existing_tx.order_id IS DISTINCT FROM v_order.id
        OR v_existing_tx.razorpay_order_id IS DISTINCT FROM p_razorpay_order_id
    ) THEN
        RAISE EXCEPTION 'PAYMENT_MISMATCH: Payment ID "%" is already bound to a different order or gateway order.', p_razorpay_payment_id;
    END IF;

    -- 4A. FAILED attempt: record attempt only, never downgrade paid order or release reservation
    IF p_gateway_status = 'failed' THEN
        IF v_existing_tx.id IS NULL THEN
            INSERT INTO public.payment_transactions (
                order_id, order_number, user_id, gateway,
                razorpay_order_id, razorpay_payment_id, razorpay_signature,
                amount, amount_paise, currency, status, payment_method,
                attempt_number, verification_source, signature_verified,
                error_code, error_description, gateway_response, failed_at
            ) VALUES (
                v_order.id, v_order.order_number, v_order.user_id, 'razorpay',
                p_razorpay_order_id, p_razorpay_payment_id, p_razorpay_signature,
                v_amount_rupees, COALESCE(p_amount_paise, v_order.amount_paise), 'INR', 'failed', p_payment_method,
                COALESCE(v_attempt.attempt_number, 1), p_verification_source, p_signature_verified,
                p_error_code, p_error_description, p_gateway_response, v_now
            );
        ELSIF v_existing_tx.status NOT IN ('captured', 'partially_refunded', 'refunded') THEN
            UPDATE public.payment_transactions
            SET status = 'failed',
                payment_method = COALESCE(p_payment_method, payment_method),
                error_code = COALESCE(p_error_code, error_code),
                error_description = COALESCE(p_error_description, error_description),
                gateway_response = COALESCE(p_gateway_response, gateway_response),
                failed_at = COALESCE(failed_at, v_now)
            WHERE id = v_existing_tx.id;
        END IF;

        IF p_webhook_event_id IS NOT NULL THEN
            UPDATE public.payment_webhook_events
            SET order_id = v_order.id, processing_status = 'processed',
                processing_note = 'Recorded failed payment attempt; reservation kept intact', processed_at = v_now
            WHERE event_id = p_webhook_event_id;
        END IF;

        INSERT INTO public.order_lifecycle_audit_logs (
            order_id, order_number, event_type, actor_type, actor_user_id, details
        ) VALUES (
            v_order.id, v_order.order_number, 'payment_attempt_failed',
            CASE WHEN p_webhook_event_id IS NOT NULL THEN 'webhook' ELSE 'system' END,
            v_order.user_id,
            pg_catalog.jsonb_build_object('razorpayPaymentId', p_razorpay_payment_id, 'errorCode', p_error_code)
        );

        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', false, 'outcome', 'FAILED_ATTEMPT_RECORDED',
            'orderPaymentStatus', v_order.payment_status, 'reservationStatus', v_order.reservation_status
        );
    END IF;

    -- 4B. AUTHORIZED only: never settle order as paid or unlock fulfillment
    IF p_gateway_status = 'authorized' THEN
        IF v_existing_tx.id IS NULL THEN
            INSERT INTO public.payment_transactions (
                order_id, order_number, user_id, gateway,
                razorpay_order_id, razorpay_payment_id, razorpay_signature,
                amount, amount_paise, currency, status, payment_method,
                attempt_number, verification_source, signature_verified,
                gateway_response, authorized_at
            ) VALUES (
                v_order.id, v_order.order_number, v_order.user_id, 'razorpay',
                p_razorpay_order_id, p_razorpay_payment_id, p_razorpay_signature,
                v_amount_rupees, p_amount_paise, 'INR', 'authorized', p_payment_method,
                COALESCE(v_attempt.attempt_number, 1), p_verification_source, p_signature_verified,
                p_gateway_response, v_now
            );
        ELSIF v_existing_tx.status = 'created' THEN
            UPDATE public.payment_transactions
            SET status = 'authorized',
                payment_method = COALESCE(p_payment_method, payment_method),
                signature_verified = (signature_verified OR p_signature_verified),
                authorized_at = COALESCE(authorized_at, v_now),
                gateway_response = COALESCE(p_gateway_response, gateway_response)
            WHERE id = v_existing_tx.id;
        END IF;

        IF p_webhook_event_id IS NOT NULL THEN
            UPDATE public.payment_webhook_events
            SET order_id = v_order.id, processing_status = 'processed',
                processing_note = 'Recorded authorized attempt awaiting capture', processed_at = v_now
            WHERE event_id = p_webhook_event_id;
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', false, 'outcome', 'AUTHORIZED_AWAITING_CAPTURE', 'orderPaymentStatus', v_order.payment_status
        );
    END IF;

    -- 4C. CAPTURED payment (verified captured funds)
    SELECT * INTO v_primary_tx
    FROM public.payment_transactions
    WHERE order_id = v_order.id AND is_primary_settlement = true
    LIMIT 1
    FOR UPDATE;

    -- Idempotent confirmation of same primary capture
    IF FOUND AND v_primary_tx.razorpay_payment_id = p_razorpay_payment_id THEN
        IF p_webhook_event_id IS NOT NULL THEN
            UPDATE public.payment_webhook_events
            SET order_id = v_order.id, processing_status = 'processed',
                processing_note = 'Idempotent confirmation of settled primary payment', processed_at = v_now
            WHERE event_id = p_webhook_event_id;
        END IF;
        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', true, 'outcome', 'ALREADY_CAPTURED',
            'orderId', v_order.id, 'orderNumber', v_order.order_number, 'paymentStatus', v_order.payment_status
        );
    END IF;

    -- Excess / duplicate DIFFERENT genuine capture on already settled order -> record evidence & flag refund
    IF FOUND AND v_primary_tx.razorpay_payment_id IS DISTINCT FROM p_razorpay_payment_id THEN
        IF v_existing_tx.id IS NULL THEN
            INSERT INTO public.payment_transactions (
                order_id, order_number, user_id, gateway,
                razorpay_order_id, razorpay_payment_id, razorpay_signature,
                amount, amount_paise, captured_amount_paise, currency,
                status, payment_method, attempt_number, verification_source,
                signature_verified, is_primary_settlement, captured_at, gateway_response
            ) VALUES (
                v_order.id, v_order.order_number, v_order.user_id, 'razorpay',
                p_razorpay_order_id, p_razorpay_payment_id, p_razorpay_signature,
                v_amount_rupees, p_amount_paise, p_amount_paise, 'INR',
                'captured', p_payment_method, COALESCE(v_attempt.attempt_number, 1), p_verification_source,
                true, false, v_now, p_gateway_response
            )
            RETURNING * INTO v_existing_tx;
        ELSIF v_existing_tx.status NOT IN ('captured', 'partially_refunded', 'refunded') THEN
            UPDATE public.payment_transactions
            SET status = 'captured', captured_amount_paise = p_amount_paise,
                is_primary_settlement = false, signature_verified = true,
                captured_at = COALESCE(captured_at, v_now),
                gateway_response = COALESCE(p_gateway_response, gateway_response)
            WHERE id = v_existing_tx.id;
        END IF;

        PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);
        UPDATE public.orders
        SET requires_manual_review = true,
            manual_review_reason = COALESCE(manual_review_reason || '; ', '') || 'DUPLICATE_CAPTURED_PAYMENT:' || p_razorpay_payment_id
        WHERE id = v_order.id;
        PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);

        IF p_webhook_event_id IS NOT NULL THEN
            UPDATE public.payment_webhook_events
            SET order_id = v_order.id, processing_status = 'processed',
                processing_note = 'Excess duplicate captured payment recorded for refund reconciliation', processed_at = v_now
            WHERE event_id = p_webhook_event_id;
        END IF;

        INSERT INTO public.order_lifecycle_audit_logs (
            order_id, order_number, event_type, actor_type, actor_user_id, details
        ) VALUES (
            v_order.id, v_order.order_number, 'duplicate_capture_recorded',
            CASE WHEN p_webhook_event_id IS NOT NULL THEN 'webhook' ELSE 'system' END,
            v_order.user_id,
            pg_catalog.jsonb_build_object(
                'primaryPaymentId', v_primary_tx.razorpay_payment_id,
                'excessPaymentId', p_razorpay_payment_id,
                'excessTransactionId', v_existing_tx.id,
                'amountPaise', p_amount_paise
            )
        );

        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', false, 'outcome', 'DUPLICATE_CAPTURE_ANOMALY',
            'orderId', v_order.id, 'primaryPaymentId', v_primary_tx.razorpay_payment_id,
            'duplicatePaymentId', p_razorpay_payment_id, 'excessTransactionId', v_existing_tx.id
        );
    END IF;

    -- First captured settlement for internal order: distinguish active vs explicit cancel vs automatic expiry
    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);

    IF v_order.reservation_status = 'active' AND v_order.status = 'New' THEN
        UPDATE public.order_inventory_reservations
        SET status = 'consumed', consumed_at = v_now
        WHERE order_id = v_order.id
          AND reservation_cycle = v_order.reservation_cycle
          AND status = 'active';

        UPDATE public.orders
        SET payment_status = 'paid',
            captured_amount_paise = p_amount_paise,
            reservation_status = 'consumed',
            paid_at = COALESCE(paid_at, v_now),
            active_razorpay_order_id = p_razorpay_order_id,
            gateway_order_state = 'created'
        WHERE id = v_order.id;

    ELSIF v_order.reservation_status = 'released'
          OR (v_order.status = 'Cancelled' AND v_order.cancellation_source IN ('customer', 'guest', 'admin')) THEN
        -- Explicitly cancelled orders MUST NEVER automatically reopen after late capture
        v_recovery_ok := false;
        v_conflict_reason := 'CAPTURED_AFTER_EXPLICIT_CANCELLATION';

        UPDATE public.orders
        SET payment_status = 'paid',
            status = 'Cancelled',
            captured_amount_paise = p_amount_paise,
            reservation_status = 'capture_conflict_unfulfilled',
            paid_at = COALESCE(paid_at, v_now),
            requires_manual_review = true,
            manual_review_reason = v_conflict_reason,
            active_razorpay_order_id = p_razorpay_order_id,
            gateway_order_state = 'created'
        WHERE id = v_order.id;

    ELSIF v_order.reservation_status = 'expired'
          AND v_order.status = 'Cancelled'
          AND v_order.cancellation_source = 'system_expiry' THEN
        -- Automatic expiry recovery ONLY when EVERY SKU and coupon rule remains valid
        FOR v_item_rec IN
            SELECT oi.product_id, SUM(oi.quantity)::INTEGER AS quantity, MAX(oi.product_name) AS product_name
            FROM public.order_items oi
            WHERE oi.order_id = v_order.id
            GROUP BY oi.product_id
            ORDER BY oi.product_id ASC NULLS LAST
        LOOP
            IF v_item_rec.product_id IS NULL THEN
                v_recovery_ok := false;
                v_conflict_reason := 'LATE_CAPTURE_SKU_DELETED';
                EXIT;
            END IF;

            SELECT * INTO v_product FROM public.products WHERE id = v_item_rec.product_id FOR UPDATE;
            IF NOT FOUND OR v_product.is_active IS DISTINCT FROM true THEN
                v_recovery_ok := false;
                v_conflict_reason := 'LATE_CAPTURE_PRODUCT_INACTIVE';
                EXIT;
            END IF;
            IF v_product.stock < v_item_rec.quantity THEN
                v_recovery_ok := false;
                v_conflict_reason := 'LATE_CAPTURE_INSUFFICIENT_STOCK';
                EXIT;
            END IF;
        END LOOP;

        IF v_recovery_ok AND v_order.coupon_id IS NOT NULL THEN
            SELECT * INTO v_coupon FROM public.coupons WHERE id = v_order.coupon_id FOR UPDATE;
            IF NOT FOUND
               OR v_coupon.is_active IS DISTINCT FROM true
               OR (v_coupon.starts_at IS NOT NULL AND v_coupon.starts_at > v_now)
               OR (v_coupon.expires_at IS NOT NULL AND v_coupon.expires_at <= v_now)
               OR (v_coupon.usage_limit IS NOT NULL AND v_coupon.times_used >= v_coupon.usage_limit)
               OR v_order.subtotal < COALESCE(v_coupon.min_order_amount, 0.00) THEN
                v_recovery_ok := false;
                v_conflict_reason := 'LATE_CAPTURE_COUPON_INELIGIBLE';
            END IF;
        END IF;

        IF v_recovery_ok THEN
            v_new_cycle := v_order.reservation_cycle + 1;
            FOR v_item_rec IN
                SELECT oi.product_id, SUM(oi.quantity)::INTEGER AS quantity
                FROM public.order_items oi
                WHERE oi.order_id = v_order.id
                GROUP BY oi.product_id
                ORDER BY oi.product_id ASC
            LOOP
                UPDATE public.products
                SET stock = stock - v_item_rec.quantity
                WHERE id = v_item_rec.product_id;

                INSERT INTO public.order_inventory_reservations (
                    order_id, reservation_cycle, product_id, quantity, status, expires_at, consumed_at
                ) VALUES (
                    v_order.id, v_new_cycle, v_item_rec.product_id, v_item_rec.quantity, 'consumed', v_now, v_now
                );
            END LOOP;

            IF v_order.coupon_id IS NOT NULL THEN
                UPDATE public.coupons SET times_used = times_used + 1 WHERE id = v_order.coupon_id;
            END IF;

            UPDATE public.orders
            SET payment_status = 'paid',
                status = 'New',
                cancelled_at = NULL,
                cancellation_source = 'none',
                cancellation_reason = NULL,
                captured_amount_paise = p_amount_paise,
                reservation_status = 'consumed',
                reservation_cycle = v_new_cycle,
                paid_at = COALESCE(paid_at, v_now),
                active_razorpay_order_id = p_razorpay_order_id,
                gateway_order_state = 'created'
            WHERE id = v_order.id;
        ELSE
            UPDATE public.orders
            SET payment_status = 'paid',
                status = 'Cancelled',
                captured_amount_paise = p_amount_paise,
                reservation_status = 'capture_conflict_unfulfilled',
                paid_at = COALESCE(paid_at, v_now),
                requires_manual_review = true,
                manual_review_reason = v_conflict_reason,
                active_razorpay_order_id = p_razorpay_order_id,
                gateway_order_state = 'created'
            WHERE id = v_order.id;
        END IF;
    ELSE
        PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);
        RAISE EXCEPTION 'RESERVATION_STATE_CONFLICT: Cannot settle order in status "%" / reservation "%".', v_order.status, v_order.reservation_status;
    END IF;

    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);

    IF v_existing_tx.id IS NOT NULL THEN
        UPDATE public.payment_transactions
        SET razorpay_signature = COALESCE(p_razorpay_signature, razorpay_signature),
            amount = v_amount_rupees,
            amount_paise = p_amount_paise,
            captured_amount_paise = p_amount_paise,
            status = 'captured',
            payment_method = COALESCE(p_payment_method, payment_method),
            verification_source = p_verification_source,
            signature_verified = true,
            is_primary_settlement = true,
            captured_at = COALESCE(captured_at, v_now),
            gateway_response = COALESCE(p_gateway_response, gateway_response)
        WHERE id = v_existing_tx.id
        RETURNING * INTO v_primary_tx;
    ELSE
        INSERT INTO public.payment_transactions (
            order_id, order_number, user_id, gateway,
            razorpay_order_id, razorpay_payment_id, razorpay_signature,
            amount, amount_paise, captured_amount_paise, currency,
            status, payment_method, attempt_number, verification_source,
            signature_verified, is_primary_settlement, captured_at, gateway_response
        ) VALUES (
            v_order.id, v_order.order_number, v_order.user_id, 'razorpay',
            p_razorpay_order_id, p_razorpay_payment_id, p_razorpay_signature,
            v_amount_rupees, p_amount_paise, p_amount_paise, 'INR',
            'captured', p_payment_method, COALESCE(v_attempt.attempt_number, 1), p_verification_source,
            true, true, v_now, p_gateway_response
        )
        RETURNING * INTO v_primary_tx;
    END IF;

    IF p_webhook_event_id IS NOT NULL THEN
        UPDATE public.payment_webhook_events
        SET order_id = v_order.id, processing_status = 'processed',
            processing_note = COALESCE(v_conflict_reason, 'Captured payment settled'), processed_at = v_now
        WHERE event_id = p_webhook_event_id;
    END IF;

    INSERT INTO public.order_lifecycle_audit_logs (
        order_id, order_number, event_type, actor_type, actor_user_id, details
    ) VALUES (
        v_order.id, v_order.order_number,
        CASE WHEN v_conflict_reason IS NOT NULL THEN 'late_capture_conflict_refund_needed' ELSE 'payment_captured' END,
        CASE WHEN p_webhook_event_id IS NOT NULL THEN 'webhook' ELSE 'system' END,
        v_order.user_id,
        pg_catalog.jsonb_build_object(
            'razorpayOrderId', p_razorpay_order_id,
            'razorpayPaymentId', p_razorpay_payment_id,
            'transactionId', v_primary_tx.id,
            'amountPaise', p_amount_paise,
            'source', p_verification_source,
            'conflictReason', v_conflict_reason
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'deduplicated', false,
        'outcome', COALESCE(v_conflict_reason, 'CAPTURED'),
        'orderId', v_order.id,
        'orderNumber', v_order.order_number,
        'primaryTransactionId', v_primary_tx.id,
        'requiresRefundReview', (v_conflict_reason IS NOT NULL),
        'conflictReason', v_conflict_reason
    );
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- RPC 5: Release expired unpaid reservations (bounded & non-blocking expiry)
-- Note: Expired creating/reconciling leases beyond lease_expires_at cannot hold
-- inventory past their reservation window indefinitely.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.release_expired_razorpay_reservations_atomic(
    p_batch_size INTEGER DEFAULT 25,
    p_order_id   UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_candidate_ids   UUID[] := '{}'::UUID[];
    v_candidate_id    UUID;
    v_locked_order    public.orders%ROWTYPE;
    v_restore_result  JSONB;
    v_attempt_count   INTEGER := 0;
    v_released_count  INTEGER := 0;
    v_now             TIMESTAMPTZ := pg_catalog.now();
BEGIN
    IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 200 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Batch size must be between 1 and 200.';
    END IF;

    -- Fetch bounded candidate IDs lock-free first, then acquire canonical per-order
    -- advisory lock inside the loop BEFORE taking FOR UPDATE on public.orders.
    SELECT COALESCE(pg_catalog.array_agg(cand.id ORDER BY cand.reservation_expires_at ASC), '{}'::UUID[])
    INTO v_candidate_ids
    FROM (
        SELECT o.id, o.reservation_expires_at
        FROM public.orders o
        WHERE o.payment_status = 'pending'
          AND o.status = 'New'
          AND o.reservation_status = 'active'
          AND o.reservation_expires_at IS NOT NULL
          AND o.reservation_expires_at <= v_now
          AND (p_order_id IS NULL OR o.id = p_order_id)
          AND NOT EXISTS (
              SELECT 1
              FROM public.razorpay_order_attempts a
              WHERE a.order_id = o.id
                AND a.status IN ('creating', 'reconciling')
                AND a.lease_expires_at > v_now
          )
        ORDER BY o.reservation_expires_at ASC
        LIMIT p_batch_size
    ) cand;

    FOREACH v_candidate_id IN ARRAY v_candidate_ids
    LOOP
        EXIT WHEN v_attempt_count >= p_batch_size;
        CONTINUE WHEN NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(v_candidate_id::TEXT, 0));

        v_attempt_count := v_attempt_count + 1;
        SELECT * INTO v_locked_order FROM public.orders WHERE id = v_candidate_id FOR UPDATE;

        IF FOUND
           AND v_locked_order.payment_status = 'pending'
           AND v_locked_order.status = 'New'
           AND v_locked_order.reservation_status = 'active'
           AND v_locked_order.reservation_expires_at <= v_now
           AND NOT EXISTS (
               SELECT 1
               FROM public.razorpay_order_attempts a
               WHERE a.order_id = v_locked_order.id
                 AND a.status IN ('creating', 'reconciling')
                 AND a.lease_expires_at > v_now
           ) THEN

            UPDATE public.razorpay_order_attempts
            SET status = 'ambiguous', lease_expires_at = NULL
            WHERE order_id = v_locked_order.id
              AND status IN ('creating', 'reconciling')
              AND (lease_expires_at IS NULL OR lease_expires_at <= v_now);

            PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);
            v_restore_result := public._restore_order_reservation_cycle_internal(
                v_locked_order, 'expired', 'active', 'system', NULL, 'PAYMENT_RESERVATION_EXPIRED'
            );

            UPDATE public.orders
            SET status = 'Cancelled',
                payment_status = 'failed',
                cancelled_at = v_now,
                cancellation_source = 'system_expiry',
                cancellation_reason = 'PAYMENT_RESERVATION_EXPIRED',
                gateway_order_state = CASE
                    WHEN gateway_order_state = 'creating' THEN 'ambiguous'
                    ELSE gateway_order_state
                END
            WHERE id = v_locked_order.id;
            PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);

            v_released_count := v_released_count + 1;
        END IF;
    END LOOP;

    RETURN pg_catalog.jsonb_build_object('releasedCount', v_released_count, 'processedAt', v_now);
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- RPC 6: Cancel eligible unpaid order explicitly (never auto-reopens)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cancel_unpaid_razorpay_order_atomic(
    p_order_id           UUID,
    p_actor_user_id      UUID DEFAULT NULL,
    p_guest_session_hash TEXT DEFAULT NULL,
    p_is_admin           BOOLEAN DEFAULT false,
    p_reason             TEXT DEFAULT 'USER_CANCELLED_UNPAID'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_order          public.orders%ROWTYPE;
    v_guest_hash     TEXT := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_guest_session_hash, ''))), '');
    v_restore_result JSONB;
    v_now            TIMESTAMPTZ := pg_catalog.now();
    v_clean_reason   TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'USER_CANCELLED_UNPAID');
    v_cancel_source  TEXT;
BEGIN
    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'ORDER_VALIDATION: Order ID is required.';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Order was not found.';
    END IF;

    IF p_is_admin IS DISTINCT FROM true THEN
        IF v_order.user_id IS DISTINCT FROM p_actor_user_id
           OR v_order.guest_session_hash IS DISTINCT FROM v_guest_hash THEN
            RAISE EXCEPTION 'ORDER_FORBIDDEN: Caller is not authorized to cancel this order.';
        END IF;
    END IF;

    IF v_order.payment_status IN ('paid', 'partially_refunded', 'refunded') THEN
        RAISE EXCEPTION 'ORDER_ALREADY_PAID: Paid orders cannot be cancelled via unpaid cancellation.';
    END IF;

    IF v_order.status = 'Cancelled' AND v_order.reservation_status IN ('released', 'expired', 'none') THEN
        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', true, 'cancelled', true, 'orderId', v_order.id,
            'orderNumber', v_order.order_number, 'reservationStatus', v_order.reservation_status
        );
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.razorpay_order_attempts a
        WHERE a.order_id = v_order.id
          AND a.status IN ('creating', 'reconciling')
          AND a.lease_expires_at > v_now
    ) THEN
        RAISE EXCEPTION 'ORDER_LEASE_ACTIVE: Payment initialization is currently in flight; retry shortly.';
    END IF;

    v_cancel_source := CASE
        WHEN p_is_admin THEN 'admin'
        WHEN p_actor_user_id IS NOT NULL THEN 'customer'
        ELSE 'guest'
    END;

    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);
    v_restore_result := public._restore_order_reservation_cycle_internal(
        v_order, 'released', 'active', v_cancel_source, p_actor_user_id, v_clean_reason
    );

    UPDATE public.orders
    SET status = 'Cancelled',
        payment_status = 'failed',
        cancelled_at = COALESCE(cancelled_at, v_now),
        cancelled_by = COALESCE(cancelled_by, p_actor_user_id),
        cancellation_source = v_cancel_source,
        cancellation_reason = COALESCE(cancellation_reason, v_clean_reason)
    WHERE id = v_order.id;
    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);

    RETURN pg_catalog.jsonb_build_object(
        'deduplicated', false, 'cancelled', true, 'orderId', v_order.id,
        'orderNumber', v_order.order_number, 'cancellationSource', v_cancel_source,
        'restoration', v_restore_result
    );
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- RPC 7A: Claim idempotent refund request (per payment_transaction quota)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.claim_razorpay_refund_atomic(
    p_order_id               UUID,
    p_refund_amount_paise    BIGINT,
    p_idempotency_key        TEXT,
    p_reason                 TEXT DEFAULT NULL,
    p_actor_admin_id         UUID DEFAULT NULL,
    p_allow_system_refund    BOOLEAN DEFAULT false,
    p_payment_transaction_id UUID DEFAULT NULL,
    p_lease_ttl_seconds      INTEGER DEFAULT 25
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_order              public.orders%ROWTYPE;
    v_tx                 public.payment_transactions%ROWTYPE;
    v_existing_refund    public.payment_refunds%ROWTYPE;
    v_committed_paise    BIGINT := 0;
    v_lease_token        UUID := gen_random_uuid();
    v_fencing_token      BIGINT;
    v_lease_expires_at   TIMESTAMPTZ;
    v_refund_id          UUID;
    v_now                TIMESTAMPTZ := pg_catalog.now();
    v_is_admin           BOOLEAN := false;
BEGIN
    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'REFUND_VALIDATION: Order ID is required.';
    END IF;
    IF p_refund_amount_paise IS NULL OR p_refund_amount_paise <= 0 THEN
        RAISE EXCEPTION 'REFUND_VALIDATION: Refund amount in paise must be positive.';
    END IF;
    IF p_idempotency_key IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_idempotency_key)) < 10 THEN
        RAISE EXCEPTION 'REFUND_VALIDATION: Refund idempotency key must be at least 10 characters.';
    END IF;
    IF p_lease_ttl_seconds IS NULL OR p_lease_ttl_seconds < 5 OR p_lease_ttl_seconds > 120 THEN
        RAISE EXCEPTION 'REFUND_VALIDATION: Refund lease TTL must be between 5 and 120 seconds.';
    END IF;

    IF p_allow_system_refund IS DISTINCT FROM true THEN
        IF p_actor_admin_id IS NULL THEN
            RAISE EXCEPTION 'REFUND_FORBIDDEN: Admin user ID is required.';
        END IF;
        SELECT COALESCE(p.is_admin, false) INTO v_is_admin
        FROM public.profiles p WHERE p.id = p_actor_admin_id;
        IF v_is_admin IS DISTINCT FROM true THEN
            RAISE EXCEPTION 'REFUND_FORBIDDEN: Caller does not have admin privileges.';
        END IF;
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Order was not found.';
    END IF;

    IF p_payment_transaction_id IS NOT NULL THEN
        SELECT * INTO v_tx
        FROM public.payment_transactions
        WHERE id = p_payment_transaction_id AND order_id = v_order.id
        FOR UPDATE;
    ELSE
        SELECT * INTO v_tx
        FROM public.payment_transactions
        WHERE order_id = v_order.id AND is_primary_settlement = true
        LIMIT 1
        FOR UPDATE;
    END IF;

    IF NOT FOUND OR v_tx.razorpay_payment_id IS NULL OR v_tx.captured_amount_paise <= 0 THEN
        RAISE EXCEPTION 'REFUND_INVALID_STATE: No captured payment transaction exists for refund.';
    END IF;

    SELECT * INTO v_existing_refund
    FROM public.payment_refunds
    WHERE idempotency_key = pg_catalog.btrim(p_idempotency_key)
    FOR UPDATE;

    IF FOUND THEN
        IF v_existing_refund.order_id IS DISTINCT FROM v_order.id
           OR v_existing_refund.payment_transaction_id IS DISTINCT FROM v_tx.id
           OR v_existing_refund.requested_amount_paise IS DISTINCT FROM p_refund_amount_paise THEN
            RAISE EXCEPTION 'REFUND_CONFLICT: Idempotency key reused with mismatched details.';
        END IF;

        IF v_existing_refund.status = 'processed' THEN
            RETURN pg_catalog.jsonb_build_object(
                'action', 'ALREADY_PROCESSED', 'refundId', v_existing_refund.id,
                'razorpayRefundId', v_existing_refund.razorpay_refund_id
            );
        END IF;

        IF v_existing_refund.status IN ('submitting', 'reconciling') AND v_existing_refund.lease_expires_at > v_now THEN
            RETURN pg_catalog.jsonb_build_object('action', 'IN_FLIGHT', 'refundId', v_existing_refund.id);
        END IF;

        IF v_existing_refund.status = 'failed' THEN
            SELECT COALESCE(pg_catalog.sum(r.requested_amount_paise), 0)::BIGINT
            INTO v_committed_paise
            FROM public.payment_refunds r
            WHERE r.payment_transaction_id = v_tx.id
              AND r.status IN ('requested', 'submitting', 'reconciling', 'pending', 'ambiguous', 'processed');

            IF (v_committed_paise + v_existing_refund.requested_amount_paise) > v_tx.captured_amount_paise THEN
                RAISE EXCEPTION 'REFUND_EXCEEDS_CAPTURED: Reconsidered failed refund of % paise exceeds remaining refundable balance (% paise).',
                    v_existing_refund.requested_amount_paise, (v_tx.captured_amount_paise - v_committed_paise);
            END IF;
        END IF;

        v_fencing_token := v_existing_refund.fencing_token + 1;
        v_lease_expires_at := v_now + pg_catalog.make_interval(secs => p_lease_ttl_seconds);
        UPDATE public.payment_refunds
        SET status = 'reconciling', fencing_token = v_fencing_token,
            lease_token = v_lease_token, lease_expires_at = v_lease_expires_at
        WHERE id = v_existing_refund.id;

        RETURN pg_catalog.jsonb_build_object(
            'action', 'RECONCILE_AT_GATEWAY', 'refundId', v_existing_refund.id,
            'idempotencyKey', v_existing_refund.idempotency_key, 'fencingToken', v_fencing_token,
            'leaseToken', v_lease_token, 'razorpayPaymentId', v_existing_refund.razorpay_payment_id,
            'razorpayRefundId', v_existing_refund.razorpay_refund_id, 'amountPaise', v_existing_refund.requested_amount_paise
        );
    END IF;

    -- Prevent overlapping ambiguous/submitting refund requests before quota commit OR allow partial within cap
    SELECT COALESCE(pg_catalog.sum(r.requested_amount_paise), 0)::BIGINT
    INTO v_committed_paise
    FROM public.payment_refunds r
    WHERE r.payment_transaction_id = v_tx.id
      AND r.status IN ('requested', 'submitting', 'reconciling', 'pending', 'ambiguous', 'processed');

    IF (v_committed_paise + p_refund_amount_paise) > v_tx.captured_amount_paise THEN
        RAISE EXCEPTION 'REFUND_EXCEEDS_CAPTURED: Refund of % paise exceeds remaining refundable balance (% paise).',
            p_refund_amount_paise, (v_tx.captured_amount_paise - v_committed_paise);
    END IF;

    v_lease_expires_at := v_now + pg_catalog.make_interval(secs => p_lease_ttl_seconds);

    INSERT INTO public.payment_refunds (
        order_id, payment_transaction_id, razorpay_payment_id,
        idempotency_key, requested_amount_paise, currency, status,
        fencing_token, lease_token, lease_expires_at, reason, requested_by
    ) VALUES (
        v_order.id, v_tx.id, v_tx.razorpay_payment_id,
        pg_catalog.btrim(p_idempotency_key), p_refund_amount_paise, 'INR', 'submitting',
        1, v_lease_token, v_lease_expires_at, p_reason, p_actor_admin_id
    )
    RETURNING id INTO v_refund_id;

    RETURN pg_catalog.jsonb_build_object(
        'action', 'CALL_GATEWAY_REFUND', 'refundId', v_refund_id,
        'idempotencyKey', pg_catalog.btrim(p_idempotency_key), 'fencingToken', 1,
        'leaseToken', v_lease_token, 'razorpayPaymentId', v_tx.razorpay_payment_id,
        'paymentTransactionId', v_tx.id, 'isPrimarySettlement', v_tx.is_primary_settlement,
        'amountPaise', p_refund_amount_paise
    );
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- RPC 7B: Reconcile sync/webhook refund outcome + enforce restock policy
-- Policy:
--   * Partial refunds NEVER restore inventory or coupon.
--   * Unshipped ('New','Accepted','Packed') FULL refund cancels order & restores ONCE.
--   * Shipped/Delivered FULL refund NEVER auto-restocks until physical return is confirmed.
--   * Excess capture refunds never alter primary order payment_status.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.reconcile_razorpay_refund_atomic(
    p_refund_id           UUID DEFAULT NULL,
    p_fencing_token       BIGINT DEFAULT NULL,
    p_lease_token         UUID DEFAULT NULL,
    p_razorpay_payment_id TEXT DEFAULT NULL,
    p_razorpay_refund_id  TEXT DEFAULT NULL,
    p_amount_paise        BIGINT DEFAULT NULL,
    p_outcome             TEXT DEFAULT NULL, -- 'pending' | 'ambiguous' | 'processed' | 'failed'
    p_webhook_event_id    TEXT DEFAULT NULL,
    p_webhook_event_type  TEXT DEFAULT NULL,
    p_payload_sha256      TEXT DEFAULT NULL,
    p_error_code          TEXT DEFAULT NULL,
    p_error_description   TEXT DEFAULT NULL,
    p_gateway_response    JSONB DEFAULT NULL,
    p_currency            TEXT DEFAULT 'INR',
    p_idempotency_key     TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_refund             public.payment_refunds%ROWTYPE;
    v_tx                 public.payment_transactions%ROWTYPE;
    v_order              public.orders%ROWTYPE;
    v_existing_wh        public.payment_webhook_events%ROWTYPE;
    v_resolved_order_id  UUID := NULL;
    v_resolved_tx_id     UUID := NULL;
    v_resolved_refund_id UUID := NULL;
    v_clean_idem_key     TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
    v_clean_currency     TEXT := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_currency, '')));
    v_processed_sum      BIGINT := 0;
    v_committed_paise    BIGINT := 0;
    v_new_tx_status      TEXT;
    v_restore_result       JSONB := NULL;
    v_unresolved_excess    BOOLEAN := false;
    v_has_unbound_inflight BOOLEAN := false;
    v_now                  TIMESTAMPTZ := pg_catalog.now();
BEGIN
    IF p_outcome IS NULL OR p_outcome NOT IN ('pending', 'ambiguous', 'processed', 'failed') THEN
        RAISE EXCEPTION 'REFUND_VALIDATION: Invalid refund outcome "%".', p_outcome;
    END IF;
    IF p_currency IS NULL OR v_clean_currency IS DISTINCT FROM 'INR' THEN
        RAISE EXCEPTION 'REFUND_CURRENCY_MISMATCH: Expected INR, got "%".', p_currency;
    END IF;
    IF p_razorpay_refund_id IS NOT NULL AND p_razorpay_refund_id !~ '^rfnd_[A-Za-z0-9]{6,64}$' THEN
        RAISE EXCEPTION 'REFUND_VALIDATION: Invalid razorpay_refund_id format.';
    END IF;
    IF p_razorpay_payment_id IS NOT NULL AND p_razorpay_payment_id !~ '^pay_[A-Za-z0-9]{6,64}$' THEN
        RAISE EXCEPTION 'REFUND_VALIDATION: Invalid razorpay_payment_id format.';
    END IF;
    IF p_amount_paise IS NOT NULL AND p_amount_paise <= 0 THEN
        RAISE EXCEPTION 'REFUND_AMOUNT_MISMATCH: Refund amount in paise must be positive.';
    END IF;
    IF p_outcome = 'processed' THEN
        IF p_razorpay_refund_id IS NULL THEN
            RAISE EXCEPTION 'REFUND_VALIDATION: Confirmed refund requires a verified razorpay_refund_id.';
        END IF;
        IF p_razorpay_payment_id IS NULL THEN
            RAISE EXCEPTION 'REFUND_VALIDATION: Confirmed refund requires a verified razorpay_payment_id.';
        END IF;
        IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
            RAISE EXCEPTION 'REFUND_AMOUNT_MISMATCH: Confirmed refund requires an explicit positive integer paise amount.';
        END IF;
    END IF;

    -- 1. Webhook event deduplication & payload-hash check (single-row event_id)
    IF p_webhook_event_id IS NOT NULL THEN
        IF p_payload_sha256 IS NULL OR p_payload_sha256 !~ '^[0-9a-fA-F]{64}$' THEN
            RAISE EXCEPTION 'WEBHOOK_VALIDATION: Valid payload SHA-256 hash is required.';
        END IF;

        SELECT * INTO v_existing_wh
        FROM public.payment_webhook_events
        WHERE event_id = p_webhook_event_id
        FOR UPDATE;

        IF FOUND THEN
            IF v_existing_wh.payload_sha256 IS DISTINCT FROM pg_catalog.lower(p_payload_sha256) THEN
                RAISE EXCEPTION 'WEBHOOK_PAYLOAD_CONFLICT: Refund webhook "%" received with mismatched payload hash.', p_webhook_event_id;
            END IF;
            IF v_existing_wh.processing_status IN ('processed', 'ignored_duplicate') THEN
                RETURN pg_catalog.jsonb_build_object('deduplicated', true, 'outcome', 'WEBHOOK_EVENT_ALREADY_PROCESSED');
            END IF;
            UPDATE public.payment_webhook_events
            SET processing_status = 'processing', received_at = v_now
            WHERE event_id = p_webhook_event_id;
        ELSE
            INSERT INTO public.payment_webhook_events (
                event_id, event_type, razorpay_payment_id, razorpay_refund_id,
                payload_sha256, processing_status
            ) VALUES (
                p_webhook_event_id, COALESCE(p_webhook_event_type, 'refund.event'),
                p_razorpay_payment_id, p_razorpay_refund_id, pg_catalog.lower(p_payload_sha256), 'processing'
            );
        END IF;
    ELSE
        -- Strictly require both lease & fencing tokens on non-webhook completions
        IF p_lease_token IS NULL OR p_fencing_token IS NULL THEN
            RAISE EXCEPTION 'REFUND_FENCING_REQUIRED: Non-webhook refund completion requires lease_token and fencing_token.';
        END IF;
    END IF;

    -- 2. Read-only target discovery BEFORE acquiring locks (enforces canonical lock order)
    IF p_refund_id IS NOT NULL THEN
        SELECT r.id, r.order_id, r.payment_transaction_id
        INTO v_resolved_refund_id, v_resolved_order_id, v_resolved_tx_id
        FROM public.payment_refunds r WHERE r.id = p_refund_id;
    ELSIF p_razorpay_refund_id IS NOT NULL THEN
        SELECT r.id, r.order_id, r.payment_transaction_id
        INTO v_resolved_refund_id, v_resolved_order_id, v_resolved_tx_id
        FROM public.payment_refunds r WHERE r.razorpay_refund_id = p_razorpay_refund_id;
    END IF;

    IF v_resolved_refund_id IS NULL AND v_clean_idem_key IS NOT NULL THEN
        SELECT r.id, r.order_id, r.payment_transaction_id
        INTO v_resolved_refund_id, v_resolved_order_id, v_resolved_tx_id
        FROM public.payment_refunds r WHERE r.idempotency_key = v_clean_idem_key;
    END IF;

    IF v_resolved_order_id IS NULL AND p_razorpay_payment_id IS NOT NULL THEN
        SELECT pt.id, pt.order_id
        INTO v_resolved_tx_id, v_resolved_order_id
        FROM public.payment_transactions pt
        WHERE pt.razorpay_payment_id = p_razorpay_payment_id;
    END IF;

    IF v_resolved_order_id IS NULL THEN
        IF p_webhook_event_id IS NOT NULL THEN
            UPDATE public.payment_webhook_events
            SET processing_status = 'unmatched_order', processing_note = 'Unknown payment/refund target', processed_at = v_now
            WHERE event_id = p_webhook_event_id;
            RETURN pg_catalog.jsonb_build_object('deduplicated', false, 'outcome', 'UNMATCHED_REFUND_PAYMENT');
        END IF;
        RAISE EXCEPTION 'REFUND_NOT_FOUND: Refund target could not be resolved.';
    END IF;

    -- 3. Strict Canonical Lock Order: advisory(order_id) -> orders -> payment_transactions -> payment_refunds
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_resolved_order_id::TEXT, 0));

    SELECT * INTO v_order FROM public.orders WHERE id = v_resolved_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Order was not found.';
    END IF;

    IF v_resolved_tx_id IS NOT NULL THEN
        SELECT * INTO v_tx FROM public.payment_transactions WHERE id = v_resolved_tx_id AND order_id = v_order.id FOR UPDATE;
    ELSIF p_razorpay_payment_id IS NOT NULL THEN
        SELECT * INTO v_tx FROM public.payment_transactions WHERE razorpay_payment_id = p_razorpay_payment_id AND order_id = v_order.id FOR UPDATE;
    END IF;
    IF v_tx.id IS NULL THEN
        RAISE EXCEPTION 'REFUND_TARGET_NOT_FOUND: Payment transaction was not found for order.';
    END IF;
    IF p_razorpay_payment_id IS NOT NULL AND p_razorpay_payment_id IS DISTINCT FROM v_tx.razorpay_payment_id THEN
        RAISE EXCEPTION 'REFUND_PAYMENT_MISMATCH: Refund payment ID "%" does not match transaction payment ID "%".',
            p_razorpay_payment_id, v_tx.razorpay_payment_id;
    END IF;

    -- Lock refund row strictly via deterministic identity (p_refund_id, razorpay_refund_id, or idempotency_key)
    IF v_resolved_refund_id IS NOT NULL THEN
        SELECT * INTO v_refund FROM public.payment_refunds WHERE id = v_resolved_refund_id FOR UPDATE;
    END IF;

    IF v_refund.id IS NULL THEN
        IF p_webhook_event_id IS NOT NULL THEN
            SELECT EXISTS (
                SELECT 1
                FROM public.payment_refunds r
                WHERE r.payment_transaction_id = v_tx.id
                  AND r.razorpay_refund_id IS NULL
                  AND r.status IN ('requested', 'submitting', 'reconciling', 'pending', 'ambiguous')
            ) INTO v_has_unbound_inflight;

            -- Never guess between simultaneous unbound in-flight refunds; preserve event for deterministic reconciliation
            IF v_has_unbound_inflight OR p_razorpay_refund_id IS NULL THEN
                UPDATE public.payment_webhook_events
                SET order_id = v_order.id,
                    razorpay_payment_id = COALESCE(p_razorpay_payment_id, v_tx.razorpay_payment_id),
                    razorpay_refund_id = COALESCE(p_razorpay_refund_id, razorpay_refund_id),
                    processing_status = 'ambiguous_reconciliation',
                    processing_note = 'Refund webhook lacked deterministic refund identity while unbound in-flight refund existed; preserved for reconciliation.',
                    processed_at = NULL
                WHERE event_id = p_webhook_event_id;

                RETURN pg_catalog.jsonb_build_object(
                    'deduplicated', false,
                    'outcome', 'AMBIGUOUS_REFUND_RECONCILIATION_REQUIRED',
                    'orderId', v_order.id,
                    'paymentTransactionId', v_tx.id,
                    'razorpayRefundId', p_razorpay_refund_id,
                    'webhookEventId', p_webhook_event_id
                );
            END IF;

            -- Genuine Razorpay-Dashboard-originated refund webhook (zero unbound local attempts)
            IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
                RAISE EXCEPTION 'REFUND_AMOUNT_MISMATCH: Explicit positive refund amount in paise is required for external refund webhooks.';
            END IF;
            IF p_razorpay_payment_id IS NULL THEN
                RAISE EXCEPTION 'REFUND_VALIDATION: External refund webhook requires verified razorpay_payment_id.';
            END IF;

            SELECT COALESCE(pg_catalog.sum(r.requested_amount_paise), 0)::BIGINT
            INTO v_committed_paise
            FROM public.payment_refunds r
            WHERE r.payment_transaction_id = v_tx.id
              AND r.status IN ('requested', 'submitting', 'reconciling', 'pending', 'ambiguous', 'processed');

            IF p_outcome <> 'failed' AND (v_committed_paise + p_amount_paise) > v_tx.captured_amount_paise THEN
                RAISE EXCEPTION 'REFUND_INVARIANT_VIOLATION: External refund webhook exceeds remaining captured balance.';
            END IF;
            IF p_amount_paise > v_tx.captured_amount_paise THEN
                RAISE EXCEPTION 'REFUND_INVARIANT_VIOLATION: External refund amount exceeds captured amount.';
            END IF;

            INSERT INTO public.payment_refunds (
                order_id, payment_transaction_id, razorpay_payment_id, razorpay_refund_id,
                idempotency_key, requested_amount_paise, currency, status, gateway_response
            ) VALUES (
                v_order.id, v_tx.id, v_tx.razorpay_payment_id, p_razorpay_refund_id,
                COALESCE(v_clean_idem_key, 'wh_' || p_razorpay_refund_id),
                p_amount_paise,
                'INR', p_outcome, p_gateway_response
            )
            RETURNING * INTO v_refund;
        ELSE
            RAISE EXCEPTION 'REFUND_NOT_FOUND: Refund record was not found.';
        END IF;
    ELSE
        -- Validate strict binding on matched refund record
        IF p_refund_id IS NOT NULL AND p_refund_id IS DISTINCT FROM v_refund.id THEN
            RAISE EXCEPTION 'REFUND_ID_MISMATCH: Internal refund ID does not match refund record.';
        END IF;
        IF v_clean_idem_key IS NOT NULL AND v_clean_idem_key IS DISTINCT FROM v_refund.idempotency_key THEN
            RAISE EXCEPTION 'REFUND_ID_MISMATCH: Refund idempotency key does not match refund record.';
        END IF;
        IF p_razorpay_payment_id IS NOT NULL AND p_razorpay_payment_id IS DISTINCT FROM v_refund.razorpay_payment_id THEN
            RAISE EXCEPTION 'REFUND_PAYMENT_MISMATCH: Gateway payment ID does not match refund record.';
        END IF;
        IF p_razorpay_refund_id IS NOT NULL AND v_refund.razorpay_refund_id IS NOT NULL AND p_razorpay_refund_id IS DISTINCT FROM v_refund.razorpay_refund_id THEN
            RAISE EXCEPTION 'REFUND_ID_MISMATCH: Gateway refund ID does not match refund record.';
        END IF;
        IF p_amount_paise IS NOT NULL AND p_amount_paise IS DISTINCT FROM v_refund.requested_amount_paise THEN
            RAISE EXCEPTION 'REFUND_AMOUNT_MISMATCH: Refund amount % paise does not match requested % paise.',
                p_amount_paise, v_refund.requested_amount_paise;
        END IF;
        IF v_refund.currency IS DISTINCT FROM v_clean_currency THEN
            RAISE EXCEPTION 'REFUND_CURRENCY_MISMATCH: Refund currency mismatch.';
        END IF;

        IF p_webhook_event_id IS NULL THEN
            IF v_refund.lease_token IS DISTINCT FROM p_lease_token THEN
                RAISE EXCEPTION 'REFUND_LEASE_CONFLICT: Stale refund lease token.';
            END IF;
            IF v_refund.fencing_token IS DISTINCT FROM p_fencing_token THEN
                RAISE EXCEPTION 'REFUND_FENCING_CONFLICT: Stale refund fencing token.';
            END IF;
            -- If webhook already reconciled this exact refund cleanly to 'processed' with same rfnd ID, confirm idempotently
            IF v_refund.status = 'processed' AND p_outcome = 'processed'
               AND (p_razorpay_refund_id IS NULL OR v_refund.razorpay_refund_id = p_razorpay_refund_id) THEN
                RETURN pg_catalog.jsonb_build_object(
                    'deduplicated', true, 'outcome', 'ALREADY_RECONCILED_BY_WEBHOOK',
                    'refundId', v_refund.id, 'refundStatus', v_refund.status,
                    'razorpayRefundId', v_refund.razorpay_refund_id,
                    'totalTxRefundedPaise', v_tx.refunded_amount_paise,
                    'transactionStatus', v_tx.status,
                    'isPrimarySettlement', v_tx.is_primary_settlement
                );
            END IF;
            IF v_refund.status NOT IN ('submitting', 'reconciling') THEN
                RAISE EXCEPTION 'REFUND_LEASE_CONFLICT: Refund status "%" is not active for lease completion.', v_refund.status;
            END IF;
            IF p_outcome = 'failed' AND v_refund.lease_expires_at IS NOT NULL AND v_refund.lease_expires_at <= v_now THEN
                RAISE EXCEPTION 'REFUND_LEASE_EXPIRED: Expired refund lease cannot self-mark failed without fresh reconciliation.';
            END IF;
        END IF;
    END IF;

    IF v_refund.status = 'processed' AND p_outcome IN ('pending', 'ambiguous', 'failed') THEN
        IF p_webhook_event_id IS NOT NULL THEN
            UPDATE public.payment_webhook_events
            SET order_id = v_order.id, processing_status = 'ignored_duplicate',
                processing_note = 'Ignored out-of-order status regression after refund processed', processed_at = v_now
            WHERE event_id = p_webhook_event_id;
        END IF;
        RETURN pg_catalog.jsonb_build_object('deduplicated', true, 'status', v_refund.status);
    END IF;

    UPDATE public.payment_refunds
    SET razorpay_refund_id = COALESCE(p_razorpay_refund_id, razorpay_refund_id),
        status = p_outcome,
        lease_expires_at = NULL,
        gateway_error_code = COALESCE(p_error_code, gateway_error_code),
        gateway_error_description = COALESCE(p_error_description, gateway_error_description),
        gateway_response = COALESCE(p_gateway_response, gateway_response),
        processed_at = CASE WHEN p_outcome = 'processed' THEN COALESCE(processed_at, v_now) ELSE processed_at END
    WHERE id = v_refund.id;

    SELECT COALESCE(pg_catalog.sum(r.requested_amount_paise), 0)::BIGINT
    INTO v_processed_sum
    FROM public.payment_refunds r
    WHERE r.payment_transaction_id = v_tx.id
      AND r.status = 'processed';

    IF v_processed_sum > v_tx.captured_amount_paise THEN
        RAISE EXCEPTION 'REFUND_INVARIANT_VIOLATION: Processed refunds (% paise) exceed captured amount (% paise).',
            v_processed_sum, v_tx.captured_amount_paise;
    END IF;

    v_new_tx_status := CASE
        WHEN v_processed_sum = 0 THEN 'captured'
        WHEN v_processed_sum < v_tx.captured_amount_paise THEN 'partially_refunded'
        ELSE 'refunded'
    END;

    UPDATE public.payment_transactions
    SET refunded_amount_paise = v_processed_sum,
        status = v_new_tx_status
    WHERE id = v_tx.id;

    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);

    IF v_tx.is_primary_settlement THEN
        UPDATE public.orders
        SET refunded_amount_paise = v_processed_sum,
            payment_status = CASE
                WHEN v_processed_sum = 0 THEN 'paid'
                WHEN v_processed_sum < v_tx.captured_amount_paise THEN 'partially_refunded'
                ELSE 'refunded'
            END
        WHERE id = v_order.id
        RETURNING * INTO v_order;

        IF v_new_tx_status = 'refunded' THEN
            IF v_order.status IN ('New', 'Accepted', 'Packed') THEN
                IF v_order.reservation_status = 'consumed' THEN
                    v_restore_result := public._restore_order_reservation_cycle_internal(
                        v_order, 'released', 'consumed',
                        CASE WHEN p_webhook_event_id IS NOT NULL THEN 'webhook' ELSE 'admin' END,
                        v_refund.requested_by,
                        'FULL_REFUND_UNSHIPPED_ORDER'
                    );
                END IF;

                UPDATE public.orders
                SET status = 'Cancelled',
                    cancelled_at = COALESCE(cancelled_at, v_now),
                    cancelled_by = COALESCE(cancelled_by, v_refund.requested_by),
                    cancellation_source = CASE WHEN cancellation_source = 'none' THEN 'system_refund' ELSE cancellation_source END,
                    cancellation_reason = COALESCE(cancellation_reason, 'FULL_REFUND_PROCESSED'),
                    requires_manual_review = CASE
                        WHEN manual_review_reason LIKE 'LATE_CAPTURE%' OR manual_review_reason LIKE 'CAPTURED_AFTER%' THEN false
                        ELSE requires_manual_review
                    END
                WHERE id = v_order.id;
            ELSE
                INSERT INTO public.order_lifecycle_audit_logs (
                    order_id, order_number, event_type, actor_type, actor_user_id, details
                ) VALUES (
                    v_order.id, v_order.order_number, 'shipped_refund_no_auto_restock',
                    CASE WHEN p_webhook_event_id IS NOT NULL THEN 'webhook' ELSE 'admin' END,
                    v_refund.requested_by,
                    pg_catalog.jsonb_build_object('orderStatus', v_order.status, 'refundedPaise', v_processed_sum)
                );
            END IF;
        END IF;
    ELSE
        SELECT EXISTS (
            SELECT 1
            FROM public.payment_transactions pt
            WHERE pt.order_id = v_order.id
              AND pt.is_primary_settlement = false
              AND pt.status IN ('captured', 'partially_refunded')
              AND pt.refunded_amount_paise < pt.captured_amount_paise
        ) INTO v_unresolved_excess;

        IF NOT v_unresolved_excess THEN
            UPDATE public.orders
            SET requires_manual_review = false
            WHERE id = v_order.id
              AND manual_review_reason LIKE 'DUPLICATE_CAPTURED_PAYMENT:%';
        END IF;
    END IF;

    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);

    IF p_webhook_event_id IS NOT NULL THEN
        UPDATE public.payment_webhook_events
        SET order_id = v_order.id, processing_status = 'processed', processed_at = v_now
        WHERE event_id = p_webhook_event_id;
    END IF;

    INSERT INTO public.order_lifecycle_audit_logs (
        order_id, order_number, event_type, actor_type, actor_user_id, details
    ) VALUES (
        v_order.id, v_order.order_number, 'refund_' || p_outcome,
        CASE WHEN p_webhook_event_id IS NOT NULL THEN 'webhook' ELSE 'admin' END,
        v_refund.requested_by,
        pg_catalog.jsonb_build_object(
            'refundId', v_refund.id,
            'transactionId', v_tx.id,
            'isPrimarySettlement', v_tx.is_primary_settlement,
            'razorpayRefundId', COALESCE(p_razorpay_refund_id, v_refund.razorpay_refund_id),
            'requestedAmountPaise', v_refund.requested_amount_paise,
            'totalTxRefundedPaise', v_processed_sum,
            'txStatus', v_new_tx_status,
            'restoration', v_restore_result
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'deduplicated', false,
        'refundId', v_refund.id,
        'refundStatus', p_outcome,
        'totalTxRefundedPaise', v_processed_sum,
        'transactionStatus', v_new_tx_status,
        'isPrimarySettlement', v_tx.is_primary_settlement,
        'restoration', v_restore_result
    );
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- RPC 8: Operator-verified resolution of ambiguous / absent gateway attempts
-- Permits a fresh POST /v1/orders ONLY after an admin confirms absence.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.resolve_ambiguous_gateway_attempt_atomic(
    p_order_id        UUID,
    p_attempt_id      UUID,
    p_actor_admin_id  UUID,
    p_resolution_note TEXT DEFAULT 'OPERATOR_VERIFIED_ABSENT_AT_GATEWAY'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_order    public.orders%ROWTYPE;
    v_attempt  public.razorpay_order_attempts%ROWTYPE;
    v_is_admin BOOLEAN := false;
    v_now      TIMESTAMPTZ := pg_catalog.now();
    v_note     TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_resolution_note), ''), 'OPERATOR_VERIFIED_ABSENT_AT_GATEWAY');
BEGIN
    IF p_order_id IS NULL OR p_attempt_id IS NULL THEN
        RAISE EXCEPTION 'OPERATOR_VALIDATION: Order ID and Attempt ID are required.';
    END IF;
    IF p_actor_admin_id IS NULL THEN
        RAISE EXCEPTION 'OPERATOR_FORBIDDEN: Admin user ID is required.';
    END IF;

    SELECT COALESCE(p.is_admin, false) INTO v_is_admin
    FROM public.profiles p
    WHERE p.id = p_actor_admin_id;
    IF v_is_admin IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'OPERATOR_FORBIDDEN: Caller does not have admin privileges.';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ORDER_NOT_FOUND: Order was not found.';
    END IF;
    IF v_order.payment_status IN ('paid', 'partially_refunded', 'refunded') THEN
        RAISE EXCEPTION 'ORDER_ALREADY_PAID: Cannot reset gateway attempt on a paid order.';
    END IF;

    SELECT * INTO v_attempt
    FROM public.razorpay_order_attempts
    WHERE id = p_attempt_id AND order_id = p_order_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ATTEMPT_NOT_FOUND: Gateway order attempt was not found.';
    END IF;
    IF v_attempt.razorpay_order_id IS NOT NULL THEN
        RAISE EXCEPTION 'ATTEMPT_ALREADY_HAS_GATEWAY_ID: Cannot reset an attempt that already holds a Razorpay order ID.';
    END IF;
    IF NOT (
        v_attempt.status IN ('ambiguous', 'reconciled_absent')
        OR (v_attempt.status IN ('creating', 'reconciling') AND (v_attempt.lease_expires_at IS NULL OR v_attempt.lease_expires_at <= v_now))
    ) THEN
        RAISE EXCEPTION 'ATTEMPT_INVALID_STATE: Attempt status "%" is not resolvable as ambiguous.', v_attempt.status;
    END IF;

    UPDATE public.razorpay_order_attempts
    SET status = 'failed_terminal',
        is_active = false,
        fencing_token = fencing_token + 1,
        lease_expires_at = NULL,
        error_code = 'OPERATOR_RESOLVED_ABSENT',
        error_description = v_note
    WHERE id = v_attempt.id;

    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', 'true', true);
    UPDATE public.orders
    SET gateway_order_state = 'unclaimed'
    WHERE id = v_order.id;
    PERFORM pg_catalog.set_config('app.razorpay_lifecycle_rpc', '', true);

    INSERT INTO public.order_lifecycle_audit_logs (
        order_id, order_number, event_type, actor_type, actor_user_id, details
    ) VALUES (
        v_order.id, v_order.order_number, 'operator_resolved_ambiguous_gateway_attempt',
        'admin', p_actor_admin_id,
        pg_catalog.jsonb_build_object(
            'attemptId', v_attempt.id,
            'receipt', v_attempt.receipt,
            'priorStatus', v_attempt.status,
            'resolutionNote', v_note
        )
    );

    RETURN pg_catalog.jsonb_build_object(
        'resolved', true,
        'orderId', v_order.id,
        'attemptId', v_attempt.id,
        'gatewayOrderState', 'unclaimed'
    );
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- RESTRICT ALL RPC EXECUTION STRICTLY TO service_role
-- ────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.create_pending_razorpay_order_atomic(
    UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_pending_razorpay_order_atomic(
    UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, INTEGER
) TO service_role;

REVOKE ALL ON FUNCTION public.claim_razorpay_order_lease_atomic(
    UUID, UUID, TEXT, INTEGER
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_razorpay_order_lease_atomic(
    UUID, UUID, TEXT, INTEGER
) TO service_role;

REVOKE ALL ON FUNCTION public.complete_razorpay_order_lease_atomic(
    UUID, UUID, BIGINT, UUID, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, JSONB
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_razorpay_order_lease_atomic(
    UUID, UUID, BIGINT, UUID, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, JSONB
) TO service_role;

REVOKE ALL ON FUNCTION public.finalize_razorpay_payment_atomic(
    UUID, TEXT, TEXT, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_razorpay_payment_atomic(
    UUID, TEXT, TEXT, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) TO service_role;

REVOKE ALL ON FUNCTION public.release_expired_razorpay_reservations_atomic(
    INTEGER, UUID
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_expired_razorpay_reservations_atomic(
    INTEGER, UUID
) TO service_role;

REVOKE ALL ON FUNCTION public.cancel_unpaid_razorpay_order_atomic(
    UUID, UUID, TEXT, BOOLEAN, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_unpaid_razorpay_order_atomic(
    UUID, UUID, TEXT, BOOLEAN, TEXT
) TO service_role;

REVOKE ALL ON FUNCTION public.claim_razorpay_refund_atomic(
    UUID, BIGINT, TEXT, TEXT, UUID, BOOLEAN, UUID, INTEGER
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_razorpay_refund_atomic(
    UUID, BIGINT, TEXT, TEXT, UUID, BOOLEAN, UUID, INTEGER
) TO service_role;

REVOKE ALL ON FUNCTION public.reconcile_razorpay_refund_atomic(
    UUID, BIGINT, UUID, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_razorpay_refund_atomic(
    UUID, BIGINT, UUID, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT
) TO service_role;

REVOKE ALL ON FUNCTION public.resolve_ambiguous_gateway_attempt_atomic(
    UUID, UUID, UUID, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_ambiguous_gateway_attempt_atomic(
    UUID, UUID, UUID, TEXT
) TO service_role;

COMMIT;

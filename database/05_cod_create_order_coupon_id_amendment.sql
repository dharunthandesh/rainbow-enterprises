-- ==============================================================================
-- Phase 4 – Stage 4.6.2.1B: Companion Checkout RPC Amendment
-- Amends public.create_cod_order_atomic ONLY to persist orders.coupon_id from the
-- locked public.coupons row used during checkout, preserving every other checkout
-- invariant, signature, return contract, HMAC identity, and security grant.
--
-- Prerequisite: database/04_cod_order_lifecycle_atomic.sql (adds orders.coupon_id)
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.create_cod_order_atomic(
    p_order_id          UUID,
    p_order_number      TEXT,
    p_user_id           UUID,
    p_customer_name     TEXT,
    p_customer_email    TEXT,
    p_customer_phone    TEXT,
    p_shipping_address  TEXT,
    p_shipping_city     TEXT,
    p_shipping_state    TEXT,
    p_shipping_zip_code TEXT,
    p_coupon_code       TEXT,
    p_notes             TEXT,
    p_items             JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_existing_order     public.orders%ROWTYPE;
    v_existing_items     JSONB;
    v_existing_sig       JSONB;
    v_requested_sig      JSONB;
    v_raw_elem           JSONB;
    v_raw_pid            TEXT;
    v_qty_json           JSONB;
    v_raw_qty            TEXT;
    v_parsed_qty         INTEGER;
    v_agg_item           RECORD;
    v_product            public.products%ROWTYPE;
    v_coupon             public.coupons%ROWTYPE;
    v_order_number       TEXT := pg_catalog.btrim(COALESCE(p_order_number, ''));
    v_customer_name      TEXT := pg_catalog.btrim(COALESCE(p_customer_name, ''));
    v_customer_email     TEXT := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_customer_email, '')));
    v_customer_phone     TEXT := pg_catalog.btrim(COALESCE(p_customer_phone, ''));
    v_shipping_address   TEXT := pg_catalog.btrim(COALESCE(p_shipping_address, ''));
    v_shipping_city      TEXT := pg_catalog.btrim(COALESCE(p_shipping_city, ''));
    v_shipping_state     TEXT := pg_catalog.btrim(COALESCE(p_shipping_state, ''));
    v_shipping_zip       TEXT := pg_catalog.btrim(COALESCE(p_shipping_zip_code, ''));
    v_normalized_coupon  TEXT := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_coupon_code, ''))), '');
    v_notes              TEXT := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
    v_applied_coupon_id  UUID := NULL;
    v_applied_coupon     TEXT := NULL;
    v_subtotal           NUMERIC(10, 2) := 0.00;
    v_shipping_cost      NUMERIC(10, 2) := 0.00;
    v_discount_amount    NUMERIC(10, 2) := 0.00;
    v_raw_discount       NUMERIC(10, 2) := 0.00;
    v_total_amount       NUMERIC(10, 2) := 0.00;
    v_order_row          public.orders%ROWTYPE;
    v_created_items      JSONB := '[]'::JSONB;
    v_now                TIMESTAMPTZ := pg_catalog.now();
    v_constraint_name    TEXT;
BEGIN
    -- 1. Validate required fields, formats, and bounds
    IF p_order_id IS NULL THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order request UUID is required.';
    END IF;

    IF pg_catalog.char_length(v_order_number) < 3 OR pg_catalog.char_length(v_order_number) > 40 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order number length is invalid.';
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

    IF p_items IS NULL
       OR pg_catalog.jsonb_typeof(p_items) <> 'array'
       OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order must contain at least one item.';
    END IF;

    IF pg_catalog.jsonb_array_length(p_items) > 50 THEN
        RAISE EXCEPTION 'CHECKOUT_VALIDATION: Order exceeds maximum allowed line items (50).';
    END IF;

    -- 2. Validate every individual JSON item strictly BEFORE aggregation
    FOR v_raw_elem IN
        SELECT value FROM pg_catalog.jsonb_array_elements(p_items)
    LOOP
        IF pg_catalog.jsonb_typeof(v_raw_elem) <> 'object' THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Each order item must be a JSON object.';
        END IF;

        IF NOT (v_raw_elem ? 'product_id') OR NOT (v_raw_elem ? 'quantity') THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Each order item must include product_id and quantity.';
        END IF;

        IF pg_catalog.jsonb_typeof(v_raw_elem->'product_id') <> 'string' THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: product_id must be a UUID string.';
        END IF;

        v_raw_pid := pg_catalog.btrim(v_raw_elem->>'product_id');
        IF v_raw_pid !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Invalid SKU UUID format "%".', v_raw_pid;
        END IF;

        v_qty_json := v_raw_elem->'quantity';
        IF pg_catalog.jsonb_typeof(v_qty_json) <> 'number' THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Quantity must be an integer.';
        END IF;

        v_raw_qty := v_raw_elem->>'quantity';
        -- Reject floats (e.g. 1.5), negatives, signs, scientific notation, or overflow
        IF v_raw_qty !~ '^[0-9]{1,4}$' THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Quantity must be a positive whole number between 1 and 100.';
        END IF;

        v_parsed_qty := v_raw_qty::INTEGER;
        IF v_parsed_qty < 1 OR v_parsed_qty > 100 THEN
            RAISE EXCEPTION 'CHECKOUT_VALIDATION: Quantity for SKU % must be between 1 and 100.', v_raw_pid;
        END IF;
    END LOOP;

    -- Build canonical aggregated signature: [{"product_id": uuid, "quantity": int}] sorted by product_id
    SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
            'product_id', agg.product_id,
            'quantity', agg.quantity
        )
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

    -- 3. Serialize concurrent retries on the same p_order_id and enforce full-fingerprint idempotency
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_order_id::TEXT, 0));

    SELECT * INTO v_existing_order
    FROM public.orders
    WHERE id = p_order_id;

    IF FOUND THEN
        -- Enforce caller ownership match (prevents cross-user or guest/auth collision)
        IF v_existing_order.user_id IS DISTINCT FROM p_user_id THEN
            RAISE EXCEPTION 'CHECKOUT_CONFLICT: Order request ID belongs to another session.';
        END IF;

        SELECT COALESCE(
            pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'product_id', oi.product_id,
                    'quantity', oi.quantity
                )
                ORDER BY oi.product_id ASC
            ),
            '[]'::JSONB
        )
        INTO v_existing_sig
        FROM public.order_items oi
        WHERE oi.order_id = v_existing_order.id;

        -- Compare full customer, shipping, notes, coupon, and SKU quantity fingerprint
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

        SELECT COALESCE(
            pg_catalog.jsonb_agg(pg_catalog.to_jsonb(oi) ORDER BY oi.created_at ASC),
            '[]'::JSONB
        )
        INTO v_existing_items
        FROM public.order_items oi
        WHERE oi.order_id = v_existing_order.id;

        -- Guest protection: never echo personal PII back from DB on unauthenticated retries
        IF p_user_id IS NULL THEN
            RETURN pg_catalog.jsonb_build_object(
                'deduplicated', true,
                'order', pg_catalog.jsonb_build_object(
                    'id', v_existing_order.id,
                    'order_number', v_existing_order.order_number,
                    'payment_method', v_existing_order.payment_method,
                    'payment_status', v_existing_order.payment_status,
                    'status', v_existing_order.status,
                    'subtotal', v_existing_order.subtotal,
                    'shipping_cost', v_existing_order.shipping_cost,
                    'discount_amount', v_existing_order.discount_amount,
                    'coupon_code', v_existing_order.coupon_code,
                    'total_amount', v_existing_order.total_amount,
                    'created_at', v_existing_order.created_at
                ),
                'items', v_existing_items
            );
        END IF;

        RETURN pg_catalog.jsonb_build_object(
            'deduplicated', true,
            'order', pg_catalog.to_jsonb(v_existing_order),
            'items', v_existing_items
        );
    END IF;

    -- Fast pre-check for order_number collision before acquiring catalog row locks
    IF EXISTS (
        SELECT 1 FROM public.orders WHERE order_number = v_order_number
    ) THEN
        RAISE EXCEPTION 'ORDER_NUMBER_CONFLICT: Order number "%" already exists.', v_order_number;
    END IF;

    -- 4. Lock SKUs in ascending UUID order (deadlock-free), validate active/stock, deduct atomically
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

    -- 5. Authoritative delivery calculation (₹0 >= ₹500, else ₹50)
    v_shipping_cost := CASE WHEN v_subtotal >= 500.00 THEN 0.00 ELSE 50.00 END;

    -- 6. Lock, validate, calculate, and redeem optional coupon atomically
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
            v_raw_discount := pg_catalog.round((v_subtotal * v_coupon.discount_value) / 100.0, 2);
        ELSE
            v_raw_discount := pg_catalog.round(v_coupon.discount_value, 2);
        END IF;

        IF v_coupon.max_discount_amount IS NOT NULL AND v_coupon.max_discount_amount > 0 THEN
            v_raw_discount := LEAST(v_raw_discount, pg_catalog.round(v_coupon.max_discount_amount, 2));
        END IF;

        v_discount_amount := GREATEST(0.00, LEAST(v_raw_discount, v_subtotal));
        v_applied_coupon_id := v_coupon.id;
        v_applied_coupon := v_coupon.code;

        UPDATE public.coupons
        SET times_used = times_used + 1
        WHERE id = v_coupon.id;
    END IF;

    v_total_amount := GREATEST(0.00, pg_catalog.round(v_subtotal + v_shipping_cost - v_discount_amount, 2));

    -- 7. Insert order header (handles order_number uniqueness collision safely)
    BEGIN
        INSERT INTO public.orders (
            id,
            order_number,
            user_id,
            customer_name,
            customer_email,
            customer_phone,
            shipping_address,
            shipping_city,
            shipping_state,
            shipping_zip_code,
            payment_method,
            payment_status,
            status,
            subtotal,
            shipping_cost,
            discount_amount,
            coupon_id,
            coupon_code,
            total_amount,
            notes
        ) VALUES (
            p_order_id,
            v_order_number,
            p_user_id,
            v_customer_name,
            v_customer_email,
            v_customer_phone,
            v_shipping_address,
            v_shipping_city,
            v_shipping_state,
            v_shipping_zip,
            'cod',
            'pending',
            'New',
            v_subtotal,
            v_shipping_cost,
            v_discount_amount,
            v_applied_coupon_id,
            v_applied_coupon,
            v_total_amount,
            v_notes
        )
        RETURNING * INTO v_order_row;
    EXCEPTION
        WHEN unique_violation THEN
            GET STACKED DIAGNOSTICS v_constraint_name = CONSTRAINT_NAME;
            IF v_constraint_name ILIKE '%order_number%' THEN
                RAISE EXCEPTION 'ORDER_NUMBER_CONFLICT: Order number "%" collided; retry with a new order number.', v_order_number;
            END IF;
            RAISE EXCEPTION 'CHECKOUT_CONFLICT: Duplicate order request ID.';
    END;

    -- 8. Insert frozen line-item snapshots from verified database prices
    INSERT INTO public.order_items (
        order_id,
        product_id,
        product_name,
        product_price,
        quantity,
        weight
    )
    SELECT
        v_order_row.id,
        p.id,
        p.name,
        p.price,
        req.quantity,
        p.weight
    FROM (
        SELECT
            (elem->>'product_id')::UUID AS product_id,
            (elem->>'quantity')::INTEGER AS quantity
        FROM pg_catalog.jsonb_array_elements(v_requested_sig) AS elem
    ) AS req
    JOIN public.products p ON p.id = req.product_id;

    SELECT COALESCE(
        pg_catalog.jsonb_agg(pg_catalog.to_jsonb(oi) ORDER BY oi.created_at ASC),
        '[]'::JSONB
    )
    INTO v_created_items
    FROM public.order_items oi
    WHERE oi.order_id = v_order_row.id;

    RETURN pg_catalog.jsonb_build_object(
        'deduplicated', false,
        'order', pg_catalog.to_jsonb(v_order_row),
        'items', v_created_items
    );
END;
$$;

REVOKE ALL ON FUNCTION public.create_cod_order_atomic(
    UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_cod_order_atomic(
    UUID, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) TO service_role;

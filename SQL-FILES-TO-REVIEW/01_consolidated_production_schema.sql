-- ==============================================================================
-- RAINBOW ENTERPRICES - CONSOLIDATED PRODUCTION DATABASE SCHEMA (SUPABASE)
-- Tables: categories, products, profiles, coupons, orders, order_items,
--         reviews, payment_transactions
--
-- Security & Architecture Highlights:
-- 1. Server-Side Checkout: Orders, order_items, and payment_transactions are
--    created and verified strictly through trusted Next.js server Route Handlers
--    using the Supabase service_role key. Direct client INSERT is completely disabled.
-- 2. Server-Side Admin Management: Admin dashboard operations run via trusted
--    Next.js server endpoints with verified admin sessions using service_role,
--    backed by secondary RLS policies for defense-in-depth.
-- 3. Automatic Profile Provisioning: Profiles are created exclusively via the
--    auth.users trigger. Direct customer INSERT on profiles is revoked.
-- 4. Profile Column Protection: Authenticated customers can UPDATE only (name, phone).
--    Direct client modification of email, is_admin, and timestamps is forbidden.
-- 5. Payment Data Protection: Authenticated customers have column-level SELECT on
--    safe fields only. razorpay_signature and gateway_response are NEVER granted to clients.
-- 6. Self-Escalation Shield: Database trigger strictly blocks non-admin users
--    from altering is_admin, with seamless bootstrap support for postgres/SQL Editor.
-- 7. Review Moderation Queue: Reviews default to is_approved = false. A security
--    trigger forces ownership to auth.uid() and prevents authors from approving
--    their own reviews or spoofing verification badges.
-- 8. Legacy Policy Cleanup: Explicitly drops all known legacy permissive policies
--    (including profiles_select_public, orders_insert_public, etc.).
-- 9. Principle of Least Privilege: Explicit table, column, and function grants
--    for anon, authenticated, and service_role.
-- 10. Idempotency: Safe for repeated execution without data loss or collision errors.
-- ==============================================================================

-- ──────────────────────────────────────────────────────────────────────────────
-- 0. EXTENSIONS & PREREQUISITES
-- ──────────────────────────────────────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ──────────────────────────────────────────────────────────────────────────────
-- 1. UTILITY FUNCTIONS
-- ──────────────────────────────────────────────────────────────────────────────

-- Auto-update updated_at timestamp on row modification
CREATE OR REPLACE FUNCTION public.handle_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = timezone('utc'::text, now());
    RETURN NEW;
END;
$$;

-- Secure admin verification function
-- SECURITY DEFINER with fixed search_path = public:
-- Runs with owner privileges to read public.profiles without triggering RLS recursion.
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
DECLARE
    _is_admin BOOLEAN;
BEGIN
    SELECT p.is_admin INTO _is_admin
    FROM public.profiles p
    WHERE p.id = auth.uid();
    RETURN COALESCE(_is_admin, false);
END;
$$;

-- ──────────────────────────────────────────────────────────────────────────────
-- 2. CATEGORIES TABLE
-- ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.categories (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT NOT NULL,
    slug        TEXT NOT NULL UNIQUE,
    description TEXT,
    image_url   TEXT,
    created_at  TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at  TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

DROP TRIGGER IF EXISTS trigger_categories_updated_at ON public.categories;
CREATE TRIGGER trigger_categories_updated_at
    BEFORE UPDATE ON public.categories
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ──────────────────────────────────────────────────────────────────────────────
-- 3. PRODUCTS TABLE (147 SKUs & Variants)
-- ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.products (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    category_id     UUID NOT NULL REFERENCES public.categories(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    slug            TEXT NOT NULL UNIQUE,
    description     TEXT,
    price           DECIMAL(10, 2) NOT NULL CHECK (price >= 0),
    original_price  DECIMAL(10, 2) CHECK (original_price >= price OR original_price IS NULL),
    weight          TEXT,
    stock           INTEGER NOT NULL DEFAULT 100 CHECK (stock >= 0),
    is_featured     BOOLEAN NOT NULL DEFAULT false,
    is_active       BOOLEAN NOT NULL DEFAULT true,
    image_url       TEXT,
    images          TEXT[] DEFAULT '{}',
    created_at      TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at      TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

DROP TRIGGER IF EXISTS trigger_products_updated_at ON public.products;
CREATE TRIGGER trigger_products_updated_at
    BEFORE UPDATE ON public.products
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ──────────────────────────────────────────────────────────────────────────────
-- 4. CUSTOMER & ADMIN PROFILES TABLE (1:1 with auth.users)
-- ──────────────────────────────────────────────────────────────────────────────
-- NOTE: Profiles are provisioned automatically via handle_new_user() trigger on auth.users.
-- Customers CANNOT directly INSERT records into public.profiles.
-- Customers can only UPDATE their own allowed fields (name, phone) via column privileges.
CREATE TABLE IF NOT EXISTS public.profiles (
    id          UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    name        TEXT,
    email       TEXT,
    phone       TEXT,
    is_admin    BOOLEAN NOT NULL DEFAULT false,
    created_at  TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at  TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

DROP TRIGGER IF EXISTS trigger_profiles_updated_at ON public.profiles;
CREATE TRIGGER trigger_profiles_updated_at
    BEFORE UPDATE ON public.profiles
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- Security trigger: Prevent non-admin users from escalating themselves to is_admin = true.
-- Features initial-bootstrap compatibility:
-- 1. Permits direct updates executed by trusted database administrative sessions
--    (e.g. Supabase SQL Editor running as postgres, supabase_admin, or service_role).
-- 2. Permits updates executed by already-verified administrators (public.is_admin()).
-- 3. Rejects unauthorized attempts from standard client/customer roles.
CREATE OR REPLACE FUNCTION public.prevent_admin_self_escalation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF NEW.is_admin <> OLD.is_admin THEN
        -- Allow execution if the physical database connection was initiated by a privileged session
        -- (e.g. Supabase SQL Editor or direct admin connection where session_user is postgres or supabase_admin).
        -- NOTE: We inspect session_user rather than current_user because in a SECURITY DEFINER
        -- function, current_user switches to the function owner (postgres), whereas session_user
        -- accurately reflects the authenticated connection role (authenticator for client API requests).
        IF session_user IN ('postgres', 'supabase_admin') THEN
            RETURN NEW;
        END IF;

        -- Allow execution if the caller is an authenticated user who is already a verified administrator
        IF public.is_admin() THEN
            RETURN NEW;
        END IF;

        -- Block all other attempts (e.g. regular authenticated customer via API or PostgREST)
        RAISE EXCEPTION 'Unauthorized: Only existing administrators or database superusers can modify administrative privileges.';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_prevent_admin_self_escalation ON public.profiles;
CREATE TRIGGER trigger_prevent_admin_self_escalation
    BEFORE UPDATE ON public.profiles
    FOR EACH ROW EXECUTE FUNCTION public.prevent_admin_self_escalation();

-- Trigger: Automatically provision public.profiles upon auth.users signup
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    INSERT INTO public.profiles (id, name, email, phone, is_admin)
    VALUES (
        NEW.id,
        COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', NEW.email),
        NEW.email,
        COALESCE(NEW.raw_user_meta_data->>'phone', ''),
        false -- Never grant admin privileges during public customer signup
    )
    ON CONFLICT (id) DO UPDATE SET
        email = EXCLUDED.email,
        name = COALESCE(public.profiles.name, EXCLUDED.name);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ──────────────────────────────────────────────────────────────────────────────
-- 5. COUPONS & DISCOUNTS TABLE
-- ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.coupons (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code                TEXT NOT NULL UNIQUE,
    discount_type       TEXT NOT NULL CHECK (discount_type IN ('percentage', 'flat')),
    discount_value      DECIMAL(10, 2) NOT NULL CHECK (discount_value > 0),
    min_order_amount    DECIMAL(10, 2) NOT NULL DEFAULT 0.00 CHECK (min_order_amount >= 0),
    max_discount_amount DECIMAL(10, 2) CHECK (max_discount_amount > 0 OR max_discount_amount IS NULL),
    is_active           BOOLEAN NOT NULL DEFAULT true,
    usage_limit         INTEGER CHECK (usage_limit > 0 OR usage_limit IS NULL),
    times_used          INTEGER NOT NULL DEFAULT 0 CHECK (times_used >= 0),
    starts_at           TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()),
    expires_at          TIMESTAMP WITH TIME ZONE,
    created_at          TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at          TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

DROP TRIGGER IF EXISTS trigger_coupons_updated_at ON public.coupons;
CREATE TRIGGER trigger_coupons_updated_at
    BEFORE UPDATE ON public.coupons
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ──────────────────────────────────────────────────────────────────────────────
-- 6. ORDERS TABLE
-- ──────────────────────────────────────────────────────────────────────────────
-- SECURITY ARCHITECTURE:
-- Orders are created exclusively via trusted Next.js server Route Handlers using service_role.
-- Clients (both authenticated and anon) have ZERO direct INSERT or UPDATE permissions.
-- The server independently retrieves authoritative product prices from public.products,
-- validates coupon discounts, calculates shipping/subtotal/total, and writes the verified row.
CREATE TABLE IF NOT EXISTS public.orders (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_number        TEXT NOT NULL UNIQUE,
    user_id             UUID REFERENCES auth.users(id) ON DELETE SET NULL,

    -- Customer snapshot (retained even if customer updates profile or orders as guest)
    customer_name       TEXT NOT NULL,
    customer_email      TEXT NOT NULL,
    customer_phone      TEXT NOT NULL,

    -- Shipping Address
    shipping_address    TEXT NOT NULL,
    shipping_city       TEXT NOT NULL,
    shipping_state      TEXT NOT NULL,
    shipping_zip_code   TEXT NOT NULL,

    -- Payment & Fulfilment Status
    payment_method      TEXT NOT NULL, -- 'COD', 'RAZORPAY', 'CARD', 'UPI', 'NETBANKING'
    payment_status      TEXT NOT NULL DEFAULT 'pending'
                            CHECK (payment_status IN ('pending', 'paid', 'failed', 'refunded')),
    status              TEXT NOT NULL DEFAULT 'New'
                            CHECK (status IN ('New', 'Accepted', 'Packed', 'Shipped', 'Delivered', 'Cancelled')),

    -- Financials (Calculated & frozen exclusively by trusted server-side checkout)
    subtotal            DECIMAL(10, 2) NOT NULL CHECK (subtotal >= 0),
    shipping_cost       DECIMAL(10, 2) NOT NULL DEFAULT 0.00 CHECK (shipping_cost >= 0),
    discount_amount     DECIMAL(10, 2) NOT NULL DEFAULT 0.00 CHECK (discount_amount >= 0),
    coupon_code         TEXT,
    total_amount        DECIMAL(10, 2) NOT NULL CHECK (total_amount >= 0),

    notes               TEXT,
    created_at          TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at          TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

DROP TRIGGER IF EXISTS trigger_orders_updated_at ON public.orders;
CREATE TRIGGER trigger_orders_updated_at
    BEFORE UPDATE ON public.orders
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ──────────────────────────────────────────────────────────────────────────────
-- 7. ORDER ITEMS TABLE
-- ──────────────────────────────────────────────────────────────────────────────
-- Line items are inserted strictly by the trusted checkout backend using service_role.
-- Regular customers cannot insert, modify, or delete line items directly.
CREATE TABLE IF NOT EXISTS public.order_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id        UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    product_id      UUID REFERENCES public.products(id) ON DELETE SET NULL,

    -- Product snapshot (frozen at time of purchase)
    product_name    TEXT NOT NULL,
    product_price   DECIMAL(10, 2) NOT NULL CHECK (product_price >= 0),
    quantity        INTEGER NOT NULL CHECK (quantity > 0),
    weight          TEXT,
    created_at      TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- ──────────────────────────────────────────────────────────────────────────────
-- 8. PRODUCT & STORE REVIEWS TABLE
-- ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.reviews (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id          UUID REFERENCES public.products(id) ON DELETE CASCADE,
    user_id             UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    reviewer_name       TEXT NOT NULL,
    reviewer_email      TEXT,
    rating              INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    title               TEXT,
    comment             TEXT NOT NULL,
    is_verified_buyer   BOOLEAN NOT NULL DEFAULT false,
    is_approved         BOOLEAN NOT NULL DEFAULT false, -- Moderation queue: pending approval by default
    created_at          TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at          TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

DROP TRIGGER IF EXISTS trigger_reviews_updated_at ON public.reviews;
CREATE TRIGGER trigger_reviews_updated_at
    BEFORE UPDATE ON public.reviews
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- Review security trigger:
-- 1. Forces user_id = auth.uid() on INSERT for non-admins.
-- 2. Forces is_approved = false and is_verified_buyer = false on INSERT for non-admins.
-- 3. Prevents non-admins from altering review ownership, product_id, or approval flags on UPDATE.
CREATE OR REPLACE FUNCTION public.handle_review_security()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NOT public.is_admin() THEN
            NEW.user_id := auth.uid();
            NEW.is_approved := false;
            NEW.is_verified_buyer := false;
        END IF;
        RETURN NEW;
    ELSIF TG_OP = 'UPDATE' THEN
        IF NOT public.is_admin() THEN
            NEW.is_approved := OLD.is_approved;
            NEW.is_verified_buyer := OLD.is_verified_buyer;
            NEW.user_id := OLD.user_id;
            NEW.product_id := OLD.product_id;
        END IF;
        RETURN NEW;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_reviews_security ON public.reviews;
CREATE TRIGGER trigger_reviews_security
    BEFORE INSERT OR UPDATE ON public.reviews
    FOR EACH ROW EXECUTE FUNCTION public.handle_review_security();

-- ──────────────────────────────────────────────────────────────────────────────
-- 9. PAYMENT TRANSACTIONS TABLE (Razorpay Architecture Ready)
-- ──────────────────────────────────────────────────────────────────────────────
-- Payment records and webhooks are ingested exclusively by trusted server-side code
-- using service_role. Regular customers cannot insert or modify payment transactions.
CREATE TABLE IF NOT EXISTS public.payment_transactions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id            UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    order_number        TEXT NOT NULL,
    user_id             UUID REFERENCES auth.users(id) ON DELETE SET NULL,

    gateway             TEXT NOT NULL DEFAULT 'razorpay',
    razorpay_order_id   TEXT UNIQUE,
    razorpay_payment_id TEXT UNIQUE,
    razorpay_signature  TEXT, -- CRITICAL: Secret cryptographic signature. Never exposed to clients.

    amount              DECIMAL(10, 2) NOT NULL CHECK (amount >= 0),
    currency            TEXT NOT NULL DEFAULT 'INR',
    status              TEXT NOT NULL DEFAULT 'created'
                            CHECK (status IN ('created', 'authorized', 'captured', 'failed', 'refunded')),
    payment_method      TEXT, -- 'upi', 'card', 'netbanking', 'wallet', 'cod'

    error_code          TEXT,
    error_description   TEXT,
    gateway_response    JSONB, -- CRITICAL: Raw gateway response. Never exposed to clients.

    created_at          TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at          TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

DROP TRIGGER IF EXISTS trigger_payment_transactions_updated_at ON public.payment_transactions;
CREATE TRIGGER trigger_payment_transactions_updated_at
    BEFORE UPDATE ON public.payment_transactions
    FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ──────────────────────────────────────────────────────────────────────────────
-- 10. PERFORMANCE INDEXES
-- ──────────────────────────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_categories_slug                   ON public.categories(slug);

CREATE INDEX IF NOT EXISTS idx_products_category_id              ON public.products(category_id);
CREATE INDEX IF NOT EXISTS idx_products_slug                     ON public.products(slug);
CREATE INDEX IF NOT EXISTS idx_products_is_featured             ON public.products(is_featured);
CREATE INDEX IF NOT EXISTS idx_products_is_active               ON public.products(is_active);

CREATE INDEX IF NOT EXISTS idx_orders_user_id                    ON public.orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_order_number               ON public.orders(order_number);
CREATE INDEX IF NOT EXISTS idx_orders_status                     ON public.orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_payment_status             ON public.orders(payment_status);
CREATE INDEX IF NOT EXISTS idx_orders_created_at                 ON public.orders(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_items_order_id              ON public.order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_product_id            ON public.order_items(product_id);

CREATE INDEX IF NOT EXISTS idx_coupons_code                      ON public.coupons(code);
CREATE INDEX IF NOT EXISTS idx_coupons_is_active                 ON public.coupons(is_active);

CREATE INDEX IF NOT EXISTS idx_reviews_product_id                ON public.reviews(product_id);
CREATE INDEX IF NOT EXISTS idx_reviews_user_id                   ON public.reviews(user_id);
CREATE INDEX IF NOT EXISTS idx_reviews_is_approved               ON public.reviews(is_approved);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_order_id     ON public.payment_transactions(order_id);
CREATE INDEX IF NOT EXISTS idx_payment_transactions_user_id      ON public.payment_transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_payment_transactions_rzp_order_id ON public.payment_transactions(razorpay_order_id);

-- ──────────────────────────────────────────────────────────────────────────────
-- 11. ENABLE ROW LEVEL SECURITY (RLS) ON ALL 8 TABLES
-- ──────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.categories           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupons              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reviews              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_transactions ENABLE ROW LEVEL SECURITY;

-- ──────────────────────────────────────────────────────────────────────────────
-- 12. LEGACY POLICY CLEANUP & SAFE PRUNING
-- ──────────────────────────────────────────────────────────────────────────────
-- Explicitly drops known legacy and permissive policies from prior migrations
-- (including database/migration_admin_tables.sql and earlier drafts).
DROP POLICY IF EXISTS "profiles_select_public"                    ON public.profiles;
DROP POLICY IF EXISTS "profiles_insert_own"                       ON public.profiles;
DROP POLICY IF EXISTS "profiles_select_own_or_admin"              ON public.profiles;
DROP POLICY IF EXISTS "profiles_update_own_or_admin"              ON public.profiles;

DROP POLICY IF EXISTS "categories_select_public"                  ON public.categories;
DROP POLICY IF EXISTS "categories_admin_all"                      ON public.categories;

DROP POLICY IF EXISTS "products_select_public"                    ON public.products;
DROP POLICY IF EXISTS "products_admin_all"                        ON public.products;

DROP POLICY IF EXISTS "coupons_select_active_or_admin"            ON public.coupons;
DROP POLICY IF EXISTS "coupons_admin_all"                         ON public.coupons;

DROP POLICY IF EXISTS "orders_insert_public"                      ON public.orders;
DROP POLICY IF EXISTS "orders_insert_checkout"                    ON public.orders;
DROP POLICY IF EXISTS "orders_select_own_or_admin"                ON public.orders;
DROP POLICY IF EXISTS "orders_update_admin_only"                  ON public.orders;
DROP POLICY IF EXISTS "orders_delete_admin_only"                  ON public.orders;
DROP POLICY IF EXISTS "orders_admin_all"                          ON public.orders;

DROP POLICY IF EXISTS "order_items_insert_public"                 ON public.order_items;
DROP POLICY IF EXISTS "order_items_insert_checkout"               ON public.order_items;
DROP POLICY IF EXISTS "order_items_select_own_or_admin"           ON public.order_items;
DROP POLICY IF EXISTS "order_items_admin_all"                     ON public.order_items;

DROP POLICY IF EXISTS "reviews_select_approved_or_author_or_admin" ON public.reviews;
DROP POLICY IF EXISTS "reviews_insert_authenticated"              ON public.reviews;
DROP POLICY IF EXISTS "reviews_update_author_or_admin"            ON public.reviews;
DROP POLICY IF EXISTS "reviews_delete_author_or_admin"            ON public.reviews;

DROP POLICY IF EXISTS "payments_select_own_or_admin"              ON public.payment_transactions;
DROP POLICY IF EXISTS "payments_admin_all"                        ON public.payment_transactions;

-- ──────────────────────────────────────────────────────────────────────────────
-- 13. CONSOLIDATED ROW LEVEL SECURITY POLICIES
-- ──────────────────────────────────────────────────────────────────────────────

-- ── Categories Policies ──
CREATE POLICY "categories_select_public"
    ON public.categories FOR SELECT
    USING (true);

CREATE POLICY "categories_admin_all"
    ON public.categories FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- ── Products Policies ──
CREATE POLICY "products_select_public"
    ON public.products FOR SELECT
    USING (is_active = true OR public.is_admin());

CREATE POLICY "products_admin_all"
    ON public.products FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- ── Profiles Policies (Zero Public Leakage) ──
-- 1. Read: Customers can view only their own profile; admins can view all profiles.
CREATE POLICY "profiles_select_own_or_admin"
    ON public.profiles FOR SELECT
    USING (auth.uid() = id OR public.is_admin());

-- 2. Update: Customers can update only their own profile row; admins can update all.
-- NOTE: Column privileges further restrict customers to modifying ONLY (name, phone).
CREATE POLICY "profiles_update_own_or_admin"
    ON public.profiles FOR UPDATE
    USING (auth.uid() = id OR public.is_admin())
    WITH CHECK (auth.uid() = id OR public.is_admin());

-- CRITICAL NOTE: Direct customer INSERT policy on profiles is deliberately OMITTED.
-- Profile insertion is handled exclusively by the auth.users trigger handle_new_user().

-- ── Coupons Policies ──
CREATE POLICY "coupons_select_active_or_admin"
    ON public.coupons FOR SELECT
    USING (is_active = true OR public.is_admin());

CREATE POLICY "coupons_admin_all"
    ON public.coupons FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- ── Orders Policies ──
-- 1. Read: Customers can view only their own orders; admins can view all.
CREATE POLICY "orders_select_own_or_admin"
    ON public.orders FOR SELECT
    USING (auth.uid() = user_id OR public.is_admin());

-- 2. Manage: Admins can update status, tracking, and details.
CREATE POLICY "orders_admin_all"
    ON public.orders FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- CRITICAL NOTE: Direct customer INSERT policy on orders is deliberately OMITTED.
-- All customer checkout operations execute via trusted server-side code using service_role.

-- ── Order Items Policies ──
-- 1. Read: Customers can view only items belonging to their own orders; admins can view all.
CREATE POLICY "order_items_select_own_or_admin"
    ON public.order_items FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.orders o
            WHERE o.id = public.order_items.order_id
              AND (o.user_id = auth.uid() OR public.is_admin())
        )
    );

-- 2. Manage: Admins have full management access.
CREATE POLICY "order_items_admin_all"
    ON public.order_items FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- CRITICAL NOTE: Direct customer INSERT policy on order_items is deliberately OMITTED.

-- ── Reviews Policies ──
-- 1. Read: Public can view approved reviews; authors can view their own pending reviews; admins can view all.
CREATE POLICY "reviews_select_approved_or_author_or_admin"
    ON public.reviews FOR SELECT
    USING (is_approved = true OR auth.uid() = user_id OR public.is_admin());

-- 2. Insert: Authenticated users can submit reviews (trigger forces user_id and pending status).
CREATE POLICY "reviews_insert_authenticated"
    ON public.reviews FOR INSERT
    WITH CHECK (auth.uid() = user_id AND user_id IS NOT NULL);

-- 3. Update: Authors can edit review content; admins can approve/reject and edit.
CREATE POLICY "reviews_update_author_or_admin"
    ON public.reviews FOR UPDATE
    USING (auth.uid() = user_id OR public.is_admin())
    WITH CHECK (auth.uid() = user_id OR public.is_admin());

-- 4. Delete: Authors can delete their own review; admins can delete any review.
CREATE POLICY "reviews_delete_author_or_admin"
    ON public.reviews FOR DELETE
    USING (auth.uid() = user_id OR public.is_admin());

-- ── Payment Transactions Policies ──
-- 1. Read: Customers can view only their own payment records; admins can view all.
-- NOTE: Column-level privileges further restrict customers from ever reading
-- razorpay_signature or raw gateway_response.
CREATE POLICY "payments_select_own_or_admin"
    ON public.payment_transactions FOR SELECT
    USING (auth.uid() = user_id OR public.is_admin());

-- 2. Manage: Admins have full access. Regular customers have zero write access.
CREATE POLICY "payments_admin_all"
    ON public.payment_transactions FOR ALL
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- ──────────────────────────────────────────────────────────────────────────────
-- 14. EXPLICIT PRIVILEGE MANAGEMENT (LEAST PRIVILEGE PRINCIPLE)
-- ──────────────────────────────────────────────────────────────────────────────

-- Step 1: Clean slate — Revoke all privileges from public and standard client roles
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- Step 2: Grant schema discovery usage
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- Step 3: Function execution permissions
-- Explicitly grant EXECUTE on public.is_admin() so RLS policies can evaluate caller role
GRANT EXECUTE ON FUNCTION public.is_admin() TO anon, authenticated, service_role;
-- Trigger functions (handle_updated_at, prevent_admin_self_escalation, handle_new_user,
-- handle_review_security) remain ungranted to anon/authenticated (internal trigger execution only).

-- Step 4: Public / Anonymous role privileges
-- Read-only access to published store catalog, active coupons, and approved reviews
GRANT SELECT ON public.categories TO anon;
GRANT SELECT ON public.products TO anon;
GRANT SELECT ON public.coupons TO anon;
GRANT SELECT ON public.reviews TO anon;

-- Step 5: Authenticated Customer role privileges
-- Catalog & approved reviews
GRANT SELECT ON public.categories TO authenticated;
GRANT SELECT ON public.products TO authenticated;
GRANT SELECT ON public.coupons TO authenticated;

-- Profile Protection:
-- Authenticated customers can SELECT their own profile, but CAN ONLY UPDATE name and phone.
-- Modifications to email, is_admin, id, created_at, and updated_at are blocked at the privilege level.
GRANT SELECT ON public.profiles TO authenticated;
GRANT UPDATE (name, phone) ON public.profiles TO authenticated;

-- Order Protection:
-- Authenticated customers can SELECT their own orders and line items.
-- Direct client INSERT, UPDATE, and DELETE are completely revoked.
GRANT SELECT ON public.orders TO authenticated;
GRANT SELECT ON public.order_items TO authenticated;

-- Payment Data Protection:
-- Authenticated customers can view only safe, non-sensitive transaction fields.
-- CRITICAL: razorpay_signature and gateway_response are EXCLUDED from this grant.
GRANT SELECT (
    id,
    order_id,
    order_number,
    user_id,
    gateway,
    razorpay_order_id,
    razorpay_payment_id,
    amount,
    currency,
    status,
    payment_method,
    error_code,
    error_description,
    created_at,
    updated_at
) ON public.payment_transactions TO authenticated;

-- Reviews: Customers can write and manage own reviews (governed by review trigger & RLS)
GRANT SELECT, INSERT, UPDATE, DELETE ON public.reviews TO authenticated;

-- Step 6: Trusted Service Role (Backend Server Handlers & Supabase Admin)
-- Full access to all tables, sequences, and routines for checkout, webhooks, and backend administration
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT ALL ON ALL ROUTINES IN SCHEMA public TO service_role;

-- ──────────────────────────────────────────────────────────────────────────────
-- 15. INITIAL ADMINISTRATOR BOOTSTRAP PROCEDURES (DOCUMENTATION)
-- ──────────────────────────────────────────────────────────────────────────────
-- Because public.prevent_admin_self_escalation() explicitly recognizes privileged database
-- sessions (session_user IN 'postgres', 'supabase_admin'),
-- you can promote the first administrator using either of the following methods:
--
-- METHOD 1 (Standard SQL Editor Execution):
-- Execute directly in the Supabase SQL Editor:
--
--     UPDATE public.profiles
--     SET is_admin = true
--     WHERE email = 'admin@rainbowenterprises.com';
--
--
-- METHOD 2 (Universal Transaction-Safe Trigger Bypass):
-- For isolated environments or automated migration runners where trigger bypass is desired:
--
--     BEGIN;
--     -- 1. Temporarily disable the escalation trigger within this transaction block
--     ALTER TABLE public.profiles DISABLE TRIGGER trigger_prevent_admin_self_escalation;
--
--     -- 2. Promote the target user account
--     UPDATE public.profiles
--     SET is_admin = true
--     WHERE email = 'admin@rainbowenterprises.com';
--
--     -- 3. Re-enable the escalation trigger immediately
--     ALTER TABLE public.profiles ENABLE TRIGGER trigger_prevent_admin_self_escalation;
--
--     -- 4. Verify promotion
--     SELECT id, name, email, is_admin FROM public.profiles WHERE email = 'admin@rainbowenterprises.com';
--     COMMIT;
--
-- Once an administrator exists, subsequent administrative actions (such as promoting
-- additional staff) can be performed securely through trusted server-side admin endpoints.

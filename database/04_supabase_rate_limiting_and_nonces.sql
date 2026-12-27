-- ============================================================================
-- Rainbow Enterprises — Stage 4.6.3.7B Migration 04 (Manual SQL Editor Execution)
-- File: database/04_supabase_rate_limiting_and_nonces.sql
-- DO NOT EXECUTE WITHOUT EXPLICIT CLIENT / OPERATOR APPROVAL
-- ============================================================================
-- Purpose:
--   Standalone Supabase PostgreSQL backend for:
--   1. Atomic distributed fixed-window endpoint rate limiting (`rate_limit_buckets`,
--      `check_rate_limit_atomic`, `purge_expired_rate_limit_state`) storing HMAC hashes
--      only (zero raw PII) and saturating hit counters cleanly.
--   2. Atomic password-recovery replay nonce & session hash consumption in ONE transaction
--      (`recovery_consumed_nonces`, `consume_recovery_pair_atomic`,
--      `is_recovery_pair_consumed`) preventing partial consumption & expired-record reuse.
-- Security Properties:
--   - Explicit migration transaction boundaries (`BEGIN; ... COMMIT;`).
--   - RLS enabled on both internal tables with zero policies.
--   - Explicit REVOKE ALL on internal tables from PUBLIC, anon, authenticated, AND
--     service_role so direct REST/PostgREST table access is blocked for all roles;
--     access is mediated exclusively through SECURITY DEFINER RPCs owned by the
--     table owner / postgres role and granted EXECUTE ONLY to `service_role`.
--   - All SECURITY DEFINER functions pin `SET search_path = pg_catalog, public, pg_temp`
--     and schema-qualify application objects cleanly.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
    bucket_key      TEXT PRIMARY KEY
                        CHECK (pg_catalog.char_length(bucket_key) BETWEEN 16 AND 160),
    hit_count       INTEGER NOT NULL DEFAULT 1
                        CHECK (hit_count >= 1),
    expires_at      TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_expires_at
    ON public.rate_limit_buckets (expires_at);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.rate_limit_buckets FROM PUBLIC;
REVOKE ALL ON TABLE public.rate_limit_buckets FROM anon;
REVOKE ALL ON TABLE public.rate_limit_buckets FROM authenticated;
REVOKE ALL ON TABLE public.rate_limit_buckets FROM service_role;

CREATE OR REPLACE FUNCTION public.check_rate_limit_atomic(
    p_key_hash TEXT,
    p_limit INTEGER,
    p_window_seconds INTEGER
)
RETURNS TABLE (
    allowed BOOLEAN,
    remaining INTEGER,
    retry_after_seconds INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now TIMESTAMPTZ := pg_catalog.now();
    v_bucket_epoch BIGINT;
    v_bucket_key TEXT;
    v_bucket_end TIMESTAMPTZ;
    v_count INTEGER;
    v_retry INTEGER;
BEGIN
    IF p_key_hash IS NULL
       OR p_key_hash !~ '^[0-9a-fA-F]{32,128}$'
       OR p_limit IS NULL
       OR p_limit < 1
       OR p_limit > 10000
       OR p_window_seconds IS NULL
       OR p_window_seconds < 1
       OR p_window_seconds > 86400 THEN
        RAISE EXCEPTION 'Invalid rate limit arguments';
    END IF;

    v_bucket_epoch := pg_catalog.floor(EXTRACT(EPOCH FROM v_now) / p_window_seconds)::BIGINT;
    v_bucket_key := pg_catalog.lower(p_key_hash) || ':' || p_window_seconds::TEXT || ':' || v_bucket_epoch::TEXT;
    v_bucket_end := pg_catalog.to_timestamp((v_bucket_epoch + 1) * p_window_seconds);

    -- Saturate hit_count at p_limit + 1 so repeated floods can never overflow INT4.
    INSERT INTO public.rate_limit_buckets (bucket_key, hit_count, expires_at)
    VALUES (v_bucket_key, 1, v_bucket_end)
    ON CONFLICT (bucket_key) DO UPDATE
        SET hit_count = CASE
                WHEN public.rate_limit_buckets.expires_at <= v_now THEN 1
                ELSE LEAST(p_limit + 1, public.rate_limit_buckets.hit_count + 1)
            END,
            expires_at = CASE
                WHEN public.rate_limit_buckets.expires_at <= v_now THEN EXCLUDED.expires_at
                ELSE public.rate_limit_buckets.expires_at
            END
    RETURNING hit_count INTO v_count;

    -- Sampled (~1/16) bounded cleanup with SKIP LOCKED to minimize lock/I/O contention.
    IF (pg_catalog.hashtext(v_bucket_key) & 15) = 0 THEN
        DELETE FROM public.rate_limit_buckets
        WHERE bucket_key IN (
            SELECT b.bucket_key
            FROM public.rate_limit_buckets b
            WHERE b.expires_at <= v_now
            ORDER BY b.expires_at ASC
            LIMIT 25
            FOR UPDATE SKIP LOCKED
        );
    END IF;

    v_retry := GREATEST(1, pg_catalog.ceil(EXTRACT(EPOCH FROM (v_bucket_end - v_now)))::INTEGER);

    RETURN QUERY SELECT
        (v_count <= p_limit),
        GREATEST(0, p_limit - v_count),
        v_retry;
END;
$$;

REVOKE ALL ON FUNCTION public.check_rate_limit_atomic(TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_rate_limit_atomic(TEXT, INTEGER, INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.check_rate_limit_atomic(TEXT, INTEGER, INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.check_rate_limit_atomic(TEXT, INTEGER, INTEGER) TO service_role;

-- ============================================================================
-- Password Recovery Nonce & Session Replay Store (SHA-256 hashes only)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.recovery_consumed_nonces (
    nonce_hash      TEXT PRIMARY KEY
                        CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
    expires_at      TIMESTAMPTZ NOT NULL,
    consumed_at     TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_recovery_consumed_nonces_expires_at
    ON public.recovery_consumed_nonces (expires_at);

ALTER TABLE public.recovery_consumed_nonces ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.recovery_consumed_nonces FROM PUBLIC;
REVOKE ALL ON TABLE public.recovery_consumed_nonces FROM anon;
REVOKE ALL ON TABLE public.recovery_consumed_nonces FROM authenticated;
REVOKE ALL ON TABLE public.recovery_consumed_nonces FROM service_role;

-- Checks and consumes BOTH recovery cookie nonce hash and session replay hash in ONE
-- serialized database transaction. If EITHER hash is already active (unexpired),
-- returns FALSE with zero partial writes.
CREATE OR REPLACE FUNCTION public.consume_recovery_pair_atomic(
    p_nonce_hash TEXT DEFAULT NULL,
    p_session_hash TEXT DEFAULT NULL,
    p_nonce_ttl_seconds INTEGER DEFAULT 900,
    p_session_ttl_seconds INTEGER DEFAULT 86400
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now TIMESTAMPTZ := pg_catalog.now();
    v_nonce TEXT;
    v_session TEXT;
    v_lock_nonce BIGINT;
    v_lock_session BIGINT;
    v_lock_first BIGINT;
    v_lock_second BIGINT;
    v_already_consumed BOOLEAN;
BEGIN
    IF (p_nonce_hash IS NULL OR p_nonce_hash = '')
       AND (p_session_hash IS NULL OR p_session_hash = '') THEN
        RAISE EXCEPTION 'At least one recovery hash must be provided';
    END IF;

    IF p_nonce_hash IS NOT NULL AND p_nonce_hash <> '' THEN
        IF p_nonce_hash !~ '^[0-9a-fA-F]{64}$' THEN
            RAISE EXCEPTION 'Invalid recovery nonce hash';
        END IF;
        v_nonce := pg_catalog.lower(p_nonce_hash);
        v_lock_nonce := pg_catalog.hashtextextended('rlpair:' || v_nonce, 0);
    END IF;

    IF p_session_hash IS NOT NULL AND p_session_hash <> '' THEN
        IF p_session_hash !~ '^[0-9a-fA-F]{64}$' THEN
            RAISE EXCEPTION 'Invalid recovery session hash';
        END IF;
        v_session := pg_catalog.lower(p_session_hash);
        v_lock_session := pg_catalog.hashtextextended('rlpair:' || v_session, 0);
    END IF;

    IF p_nonce_ttl_seconds IS NULL OR p_nonce_ttl_seconds < 1 OR p_nonce_ttl_seconds > 604800 THEN
        RAISE EXCEPTION 'Invalid nonce TTL seconds';
    END IF;
    IF p_session_ttl_seconds IS NULL OR p_session_ttl_seconds < 1 OR p_session_ttl_seconds > 604800 THEN
        RAISE EXCEPTION 'Invalid session TTL seconds';
    END IF;

    -- Acquire deterministic advisory transaction locks strictly ordered by the actual
    -- 64-bit BIGINT lock keys so concurrent requests never deadlock or partially consume.
    IF v_lock_nonce IS NOT NULL AND v_lock_session IS NOT NULL AND v_lock_nonce <> v_lock_session THEN
        v_lock_first := LEAST(v_lock_nonce, v_lock_session);
        v_lock_second := GREATEST(v_lock_nonce, v_lock_session);
        PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_first);
        PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_second);
    ELSE
        v_lock_first := COALESCE(v_lock_nonce, v_lock_session);
        PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_first);
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.recovery_consumed_nonces r
        WHERE r.expires_at > v_now
          AND (
              (v_nonce IS NOT NULL AND r.nonce_hash = v_nonce)
              OR (v_session IS NOT NULL AND r.nonce_hash = v_session)
          )
    ) INTO v_already_consumed;

    IF v_already_consumed THEN
        RETURN FALSE;
    END IF;

    IF v_nonce IS NOT NULL AND v_session IS NOT NULL AND v_nonce = v_session THEN
        INSERT INTO public.recovery_consumed_nonces (nonce_hash, expires_at, consumed_at)
        VALUES (
            v_nonce,
            v_now + pg_catalog.make_interval(secs => GREATEST(p_nonce_ttl_seconds, p_session_ttl_seconds)),
            v_now
        )
        ON CONFLICT (nonce_hash) DO UPDATE
            SET expires_at = GREATEST(public.recovery_consumed_nonces.expires_at, EXCLUDED.expires_at),
                consumed_at = v_now;
    ELSE
        IF v_nonce IS NOT NULL THEN
            INSERT INTO public.recovery_consumed_nonces (nonce_hash, expires_at, consumed_at)
            VALUES (v_nonce, v_now + pg_catalog.make_interval(secs => p_nonce_ttl_seconds), v_now)
            ON CONFLICT (nonce_hash) DO UPDATE
                SET expires_at = GREATEST(public.recovery_consumed_nonces.expires_at, EXCLUDED.expires_at),
                    consumed_at = v_now;
        END IF;

        IF v_session IS NOT NULL THEN
            INSERT INTO public.recovery_consumed_nonces (nonce_hash, expires_at, consumed_at)
            VALUES (v_session, v_now + pg_catalog.make_interval(secs => p_session_ttl_seconds), v_now)
            ON CONFLICT (nonce_hash) DO UPDATE
                SET expires_at = GREATEST(public.recovery_consumed_nonces.expires_at, EXCLUDED.expires_at),
                    consumed_at = v_now;
        END IF;
    END IF;

    DELETE FROM public.recovery_consumed_nonces
    WHERE nonce_hash IN (
        SELECT r.nonce_hash
        FROM public.recovery_consumed_nonces r
        WHERE r.expires_at <= v_now
        ORDER BY r.expires_at ASC
        LIMIT 25
        FOR UPDATE SKIP LOCKED
    );

    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_recovery_pair_atomic(TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_recovery_pair_atomic(TEXT, TEXT, INTEGER, INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.consume_recovery_pair_atomic(TEXT, TEXT, INTEGER, INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.consume_recovery_pair_atomic(TEXT, TEXT, INTEGER, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.is_recovery_pair_consumed(
    p_nonce_hash TEXT DEFAULT NULL,
    p_session_hash TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_nonce TEXT;
    v_session TEXT;
BEGIN
    IF (p_nonce_hash IS NULL OR p_nonce_hash = '')
       AND (p_session_hash IS NULL OR p_session_hash = '') THEN
        RETURN FALSE;
    END IF;

    IF p_nonce_hash IS NOT NULL AND p_nonce_hash <> '' THEN
        IF p_nonce_hash !~ '^[0-9a-fA-F]{64}$' THEN
            RAISE EXCEPTION 'Invalid recovery nonce hash';
        END IF;
        v_nonce := pg_catalog.lower(p_nonce_hash);
    END IF;

    IF p_session_hash IS NOT NULL AND p_session_hash <> '' THEN
        IF p_session_hash !~ '^[0-9a-fA-F]{64}$' THEN
            RAISE EXCEPTION 'Invalid recovery session hash';
        END IF;
        v_session := pg_catalog.lower(p_session_hash);
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.recovery_consumed_nonces r
        WHERE r.expires_at > pg_catalog.now()
          AND (
              (v_nonce IS NOT NULL AND r.nonce_hash = v_nonce)
              OR (v_session IS NOT NULL AND r.nonce_hash = v_session)
          )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.is_recovery_pair_consumed(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_recovery_pair_consumed(TEXT, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.is_recovery_pair_consumed(TEXT, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.is_recovery_pair_consumed(TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.consume_recovery_nonce_atomic(
    p_nonce_hash TEXT,
    p_ttl_seconds INTEGER
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    RETURN public.consume_recovery_pair_atomic(p_nonce_hash, NULL, p_ttl_seconds, p_ttl_seconds);
END;
$$;

REVOKE ALL ON FUNCTION public.consume_recovery_nonce_atomic(TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_recovery_nonce_atomic(TEXT, INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.consume_recovery_nonce_atomic(TEXT, INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.consume_recovery_nonce_atomic(TEXT, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.is_recovery_nonce_consumed(
    p_nonce_hash TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    RETURN public.is_recovery_pair_consumed(p_nonce_hash, NULL);
END;
$$;

REVOKE ALL ON FUNCTION public.is_recovery_nonce_consumed(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_recovery_nonce_consumed(TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.is_recovery_nonce_consumed(TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.is_recovery_nonce_consumed(TEXT) TO service_role;

-- Bounded batch purge utility for optional scheduled maintenance
CREATE OR REPLACE FUNCTION public.purge_expired_rate_limit_state(
    p_batch_size INTEGER DEFAULT 500
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now TIMESTAMPTZ := pg_catalog.now();
    v_deleted_rl INTEGER := 0;
    v_deleted_nonces INTEGER := 0;
    v_limit INTEGER := GREATEST(1, LEAST(5000, COALESCE(p_batch_size, 500)));
BEGIN
    DELETE FROM public.rate_limit_buckets
    WHERE bucket_key IN (
        SELECT b.bucket_key
        FROM public.rate_limit_buckets b
        WHERE b.expires_at <= v_now
        ORDER BY b.expires_at ASC
        LIMIT v_limit
        FOR UPDATE SKIP LOCKED
    );
    GET DIAGNOSTICS v_deleted_rl = ROW_COUNT;

    DELETE FROM public.recovery_consumed_nonces
    WHERE nonce_hash IN (
        SELECT r.nonce_hash
        FROM public.recovery_consumed_nonces r
        WHERE r.expires_at <= v_now
        ORDER BY r.expires_at ASC
        LIMIT v_limit
        FOR UPDATE SKIP LOCKED
    );
    GET DIAGNOSTICS v_deleted_nonces = ROW_COUNT;

    RETURN v_deleted_rl + v_deleted_nonces;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_expired_rate_limit_state(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.purge_expired_rate_limit_state(INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.purge_expired_rate_limit_state(INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_rate_limit_state(INTEGER) TO service_role;

COMMIT;

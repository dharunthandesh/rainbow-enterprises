-- ============================================================================
-- Rainbow Enterprises — Stage 4.6.3.7C Migration 04 Transactional Amendment
-- File: database/04b_migration_04_pair_ttl_amendment.sql
-- DO NOT EXECUTE WITHOUT EXPLICIT CLIENT / OPERATOR APPROVAL
-- ============================================================================
-- Purpose:
--   Updates already-deployed `public.consume_recovery_pair_atomic` in a single
--   transaction so identical `p_nonce_hash` and `p_session_hash` values retain
--   GREATEST(p_nonce_ttl_seconds, p_session_ttl_seconds) rather than shrinking
--   session retention down to p_nonce_ttl_seconds.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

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

COMMIT;

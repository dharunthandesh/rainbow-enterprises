-- ============================================================================
-- Rainbow Enterprises — Stage 4.6.3.7C Migration 05 (Manual SQL Editor Execution)
-- File: database/05_product_stock_version_concurrency.sql
-- DO NOT EXECUTE WITHOUT EXPLICIT CLIENT / OPERATOR APPROVAL
-- ============================================================================
-- Purpose:
--   Standalone monotonic optimistic concurrency column (`stock_version`) on
--   `public.products` so ALL stock mutations (checkout RPCs, reservation releases,
--   admin stock updates, direct SQL maintenance) atomically increment `stock_version`
--   while explicitly preserving `OLD.stock_version` on metadata-only edits and
--   blocking direct `stock_version` manipulation on INSERT or UPDATE.
--
-- Index & Trigger Compatibility Evaluation:
--   - A composite `(id, stock_version)` index was intentionally OMITTED because `id`
--     is already `products_pkey` (PRIMARY KEY), avoiding redundant write amplification.
--   - `trigger_products_guard_stock_version` ('g') runs alphabetically before
--     `trigger_products_updated_at` ('u'); neither modifies the other's target column.
--   - Uses `SET LOCAL lock_timeout = '5s'` inside an explicit `BEGIN; ... COMMIT;`
--     transaction so DDL fails fast instead of blocking live reads/writes indefinitely.
--   - Existing RLS policies and role grants on `public.products` remain unchanged.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.products
    ADD COLUMN IF NOT EXISTS stock_version BIGINT NOT NULL DEFAULT 1;

CREATE OR REPLACE FUNCTION public.guard_and_bump_product_stock_version()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        -- Prevent arbitrary initial stock_version manipulation on product creation.
        NEW.stock_version := 1;
        RETURN NEW;
    END IF;

    IF NEW.stock IS DISTINCT FROM OLD.stock THEN
        NEW.stock_version := COALESCE(OLD.stock_version, 1) + 1;
    ELSE
        -- Explicitly preserve OLD.stock_version on metadata-only updates and
        -- block direct `SET stock_version = ...` manipulation.
        NEW.stock_version := COALESCE(OLD.stock_version, 1);
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_products_bump_stock_version ON public.products;
DROP TRIGGER IF EXISTS trigger_products_guard_stock_version ON public.products;
CREATE TRIGGER trigger_products_guard_stock_version
    BEFORE INSERT OR UPDATE ON public.products
    FOR EACH ROW
    EXECUTE FUNCTION public.guard_and_bump_product_stock_version();

COMMIT;

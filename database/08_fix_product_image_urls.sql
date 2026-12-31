-- Narrowly scoped product image remediation for Bug 2 (Sprint 2)
-- Do NOT execute without explicit operator review and approval.
-- Target rows verified read-only against live public.products:
--   1. Parboiled Rice (1Kg) -> d0000000-0000-0000-0000-000000000099
--      Replace BROKEN-PARBOILED-RICE.jpg with verified asset /products/RAINBOW ENTERPRISES/12. Rice/PARBOILED-RICE-1.jpg
--   2. Hair Care Oil (100ml) -> d0000000-0000-0000-0000-000000000122
--      Clear mismatched OIL-CAKE-TREE-POWDER.jpg to NULL (no genuine Hair Care Oil asset exists in public/products/ yet;
--      storefront renders clean botanical placeholder until the authentic product photo is uploaded).

BEGIN;

UPDATE public.products
SET
  image_url = '/products/RAINBOW ENTERPRISES/12. Rice/PARBOILED-RICE-1.jpg',
  images = ARRAY['/products/RAINBOW ENTERPRISES/12. Rice/PARBOILED-RICE-1.jpg']::TEXT[]
WHERE id = 'd0000000-0000-0000-0000-000000000099'::uuid
  AND slug = 'parboiled-rice-1kg'
  AND image_url = '/products/RAINBOW ENTERPRISES/12. Rice/BROKEN-PARBOILED-RICE.jpg';

UPDATE public.products
SET
  image_url = NULL,
  images = '{}'::TEXT[]
WHERE id = 'd0000000-0000-0000-0000-000000000122'::uuid
  AND slug = 'hair-care-oil-100ml'
  AND image_url = '/products/RAINBOW ENTERPRISES/14. Personal Care Products/OIL-CAKE-TREE-POWDER.jpg';

COMMIT;

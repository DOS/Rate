-- Item-model E2E fixture (DOS/Rate#1159), applied by `scripts/e2e/run.mjs --item-model`
-- after apps/web/e2e/seed.sql and the DOS-Me M0 + M1+M2 proposals
-- (Docs/Proposals/2026-10-29-dos-me-m0-seed-rekey.sql, 2026-10-28-dos-me-m1-m2-items.sql).
-- Synthetic catalog rows only, no credentials.
--
-- One multi-size Item (`e2e:item-phone`: 128gb and 256gb published, a retired `unknown`)
-- and one Item an admin set back to draft while its variant stays published
-- (`e2e:item-draft`), so only the Item route can 404 it. The M1 trigger creates the Items
-- from the masters' keys.

INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, category_id, status,
                                  storage_gb, min_price, max_price, merchant_count)
VALUES
  ('17e00000-0000-4000-8000-000000000128', 'E2E', 'Item Phone', 'e2e:item-phone:128gb',
   'E2E Item Phone 128GB', 'e2e-item-phone-128gb', 'c0000000-0000-4000-8000-000000000001',
   'published', 128, 10990000, 10990000, 1),
  ('17e00000-0000-4000-8000-000000000256', 'E2E', 'Item Phone', 'e2e:item-phone:256gb',
   'E2E Item Phone 256GB', 'e2e-item-phone-256gb', 'c0000000-0000-4000-8000-000000000001',
   'published', 256, 12990000, 12990000, 1),
  ('17e00000-0000-4000-8000-0000000000aa', 'E2E', 'Item Phone', 'e2e:item-phone:unknown',
   'E2E Item Phone', 'e2e-item-phone-unknown', 'c0000000-0000-4000-8000-000000000001',
   'published', NULL, 9990000, 9990000, 1),
  ('17e00000-0000-4000-8000-0000000000df', 'E2E', 'Item Draft', 'e2e:item-draft:128gb',
   'E2E Item Draft 128GB', 'e2e-item-draft-128gb', 'c0000000-0000-4000-8000-000000000001',
   'published', 128, 8990000, 8990000, 1)
ON CONFLICT (id) DO NOTHING;

-- A seller with no data at all (DOS/Rate#1484): an Official Mall with no DOSafe score
-- (risk_score left at its default 0), no reviews and no stored score. Its 256GB offer
-- shows "no data yet", never "trust 100%" from the Official Mall's 0 review baseline.
-- Dearer than the other 256GB offer, so the Item's prices do not change.
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES ('17e00000-0000-4000-8000-0000000d1484', 'shopee', 'e2e_item_no_data',
        'E2E Item No Data Mall', 'e2e-item-no-data-mall', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, brand,
                           category_id, price_current, url, cluster_id)
VALUES
  ('27e00000-0000-4000-8000-0000000d1484', '17e00000-0000-4000-8000-0000000d1484', 'shopee',
   'e2e_item_256_no_data', 'E2E Item Phone 256GB no-data seller', 'E2E',
   'c0000000-0000-4000-8000-000000000001', 13490000, 'https://shopee.vn/e2e-item-256-no-data',
   '17e00000-0000-4000-8000-000000000256'),
  ('27e00000-0000-4000-8000-000000000128', '11111111-1111-4111-8111-111111111111', 'shopee',
   'e2e_item_128', 'E2E Item Phone 128GB', 'E2E', 'c0000000-0000-4000-8000-000000000001',
   10990000, 'https://shopee.vn/e2e-item-128', '17e00000-0000-4000-8000-000000000128'),
  ('27e00000-0000-4000-8000-000000000256', '11111111-1111-4111-8111-111111111111', 'shopee',
   'e2e_item_256', 'E2E Item Phone 256GB', 'E2E', 'c0000000-0000-4000-8000-000000000001',
   12990000, 'https://shopee.vn/e2e-item-256', '17e00000-0000-4000-8000-000000000256'),
  ('27e00000-0000-4000-8000-0000000000aa', '11111111-1111-4111-8111-111111111112', 'tiki',
   'e2e_item_unknown', 'E2E Item Phone', 'E2E', 'c0000000-0000-4000-8000-000000000001',
   9990000, 'https://tiki.vn/e2e-item-unknown', '17e00000-0000-4000-8000-0000000000aa')
ON CONFLICT (id) DO NOTHING;

-- The 128GB variant is the Item's default; the unknown variant is retired the way the
-- importer does it (its listing keeps the Item with no variant, the variant is archived).
UPDATE rate.items SET default_variant_id = '17e00000-0000-4000-8000-000000000128'
WHERE item_key = 'e2e:item-phone';
SELECT rate.retire_item_unknown_variant(id) FROM rate.items WHERE item_key = 'e2e:item-phone';
SELECT rate.refresh_item_stats(id) FROM rate.items WHERE item_key LIKE 'e2e:%';
-- An admin unpublishes the Item; its variant stays published (the variant lookup alone
-- would still find it).
UPDATE rate.items SET status = 'draft' WHERE item_key = 'e2e:item-draft';

-- A re-key changed these Items' slugs; metadata.previous_slugs keeps the old URL
-- (DOS/Rate#2279). The unpublished Item's old slug must stay a 404.
UPDATE rate.items SET metadata = metadata || '{"previous_slugs": ["e2e-item-phone-old"]}'::jsonb
WHERE item_key = 'e2e:item-phone';
UPDATE rate.items SET metadata = metadata || '{"previous_slugs": ["e2e-item-draft-old"]}'::jsonb
WHERE item_key = 'e2e:item-draft';

-- A six-size Item (DOS/Rate#1285): above the lazy threshold, so its page renders only the
-- default size's panels and loads the others from /api/v1/rate/item-size/{slug}. Six
-- listings per size with ten history points each, so the payload difference shows.
INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, category_id, status,
                                  storage_gb, min_price, max_price, merchant_count)
SELECT ('17e00000-0000-4000-8000-0000000b' || lpad(g::text, 4, '0'))::uuid, 'E2E', 'Item Big',
       'e2e:item-big:' || (64 * 2 ^ (g - 1))::int || 'gb',
       'E2E Item Big ' || (64 * 2 ^ (g - 1))::int || 'GB',
       'e2e-item-big-' || (64 * 2 ^ (g - 1))::int || 'gb',
       'c0000000-0000-4000-8000-000000000001', 'published', (64 * 2 ^ (g - 1))::int,
       10000000 + g * 1000000, 10000000 + g * 1000000 + 500000, 2
FROM generate_series(1, 6) AS g
ON CONFLICT (id) DO NOTHING;

INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, brand,
                           category_id, price_current, url, cluster_id)
SELECT ('27e00000-0000-4000-8000-0000000b' || lpad((g * 10 + l)::text, 4, '0'))::uuid,
       CASE WHEN l % 2 = 0 THEN '11111111-1111-4111-8111-111111111111'::uuid
            ELSE '11111111-1111-4111-8111-111111111112'::uuid END,
       CASE WHEN l % 2 = 0 THEN 'shopee' ELSE 'tiki' END,
       'e2e_item_big_' || g || '_' || l,
       'E2E Item Big ' || (64 * 2 ^ (g - 1))::int || 'GB listing ' || l,
       'E2E', 'c0000000-0000-4000-8000-000000000001',
       10000000 + g * 1000000 + l * 100000,
       'https://shopee.vn/e2e-item-big-' || g || '-' || l,
       ('17e00000-0000-4000-8000-0000000b' || lpad(g::text, 4, '0'))::uuid
FROM generate_series(1, 6) AS g, generate_series(1, 6) AS l
ON CONFLICT (id) DO NOTHING;

INSERT INTO rate.price_history (product_id, price, recorded_at)
SELECT ('27e00000-0000-4000-8000-0000000b' || lpad((g * 10 + l)::text, 4, '0'))::uuid,
       10000000 + g * 1000000 + l * 100000 + d * 50000, now() - (d || ' days')::interval
FROM generate_series(1, 6) AS g, generate_series(1, 6) AS l, generate_series(1, 10) AS d;

SELECT rate.refresh_item_stats(id) FROM rate.items WHERE item_key = 'e2e:item-big';

-- previous_slugs redirects (DOS/Rate#2402). `e2e:item-merge` is the survivor of a merge: it
-- lists four slugs it answers for after the re-key.
--   e2e-item-merge-old   a plain rename of its own slug
--   e2e-item-merge-dup   the slug of `e2e:item-merge-dup`, a duplicate Item archived by the
--                        merge (its row and its archived variant keep the slug)
--   e2e-item-phone       the LIVE slug of another Item, and
--   e2e-item-phone-128gb a LIVE variant slug of that Item: both stay where they are, the
--                        live slug wins over previous_slugs
INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, category_id, status,
                                  storage_gb, min_price, max_price, merchant_count)
VALUES
  ('17e00000-0000-4000-8000-0000000e0064', 'E2E', 'Item Merge', 'e2e:item-merge:64gb',
   'E2E Item Merge 64GB', 'e2e-item-merge-64gb', 'c0000000-0000-4000-8000-000000000001',
   'published', 64, 5990000, 5990000, 1),
  ('17e00000-0000-4000-8000-0000000e0128', 'E2E', 'Item Merge', 'e2e:item-merge:128gb',
   'E2E Item Merge 128GB', 'e2e-item-merge-128gb', 'c0000000-0000-4000-8000-000000000001',
   'published', 128, 6990000, 6990000, 1),
  ('17e00000-0000-4000-8000-0000000e0d64', 'E2E', 'Item Merge Dup', 'e2e:item-merge-dup:64gb',
   'E2E Item Merge Dup 64GB', 'e2e-item-merge-dup-64gb', 'c0000000-0000-4000-8000-000000000001',
   'published', 64, 5890000, 5890000, 1)
ON CONFLICT (id) DO NOTHING;

INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, brand,
                           category_id, price_current, url, cluster_id)
VALUES
  ('27e00000-0000-4000-8000-0000000e0064', '11111111-1111-4111-8111-111111111111', 'shopee',
   'e2e_item_merge_64', 'E2E Item Merge 64GB', 'E2E', 'c0000000-0000-4000-8000-000000000001',
   5990000, 'https://shopee.vn/e2e-item-merge-64', '17e00000-0000-4000-8000-0000000e0064'),
  ('27e00000-0000-4000-8000-0000000e0128', '11111111-1111-4111-8111-111111111111', 'shopee',
   'e2e_item_merge_128', 'E2E Item Merge 128GB', 'E2E', 'c0000000-0000-4000-8000-000000000001',
   6990000, 'https://shopee.vn/e2e-item-merge-128', '17e00000-0000-4000-8000-0000000e0128')
ON CONFLICT (id) DO NOTHING;

UPDATE rate.items
SET metadata = metadata || '{"previous_slugs": ["e2e-item-merge-old", "e2e-item-merge-dup", "e2e-item-phone", "e2e-item-phone-128gb"]}'::jsonb
WHERE item_key = 'e2e:item-merge';
SELECT rate.refresh_item_stats(id) FROM rate.items WHERE item_key = 'e2e:item-merge';

-- The merge archived the duplicate: its variant, then the Item. Nothing refreshes it
-- afterwards, so it stays archived with its slug on the row.
UPDATE rate.master_products SET status = 'archived'
WHERE id = '17e00000-0000-4000-8000-0000000e0d64';
UPDATE rate.items SET status = 'archived' WHERE item_key = 'e2e:item-merge-dup';

-- A published master with no listing at all (DOS/Rate#3475): a data job once took the last
-- offer away from three published masters and drafted them, so they 404ed. Rate is a
-- directory: no offer, no price and no reviews never unpublish or hide a published product.
INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, category_id, status,
                                  storage_gb, min_price, max_price, merchant_count)
VALUES
  ('17e00000-0000-4000-8000-0000000e0f00', 'E2E', 'Item No Offers', 'e2e:item-no-offers:128gb',
   'E2E Item No Offers 128GB', 'e2e-item-no-offers-128gb',
   'c0000000-0000-4000-8000-000000000001', 'published', 128, 0, 0, 0)
ON CONFLICT (id) DO NOTHING;
SELECT rate.refresh_item_stats(id) FROM rate.items WHERE item_key = 'e2e:item-no-offers';

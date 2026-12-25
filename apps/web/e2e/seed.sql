-- Minimal catalog for the browser E2E suite (scripts/e2e/run.mjs): one
-- category, two published smartphones with offers from two merchants, price
-- history and reviews that count toward the rating. Fixed ids keep the specs
-- readable.

INSERT INTO rate.categories (id, name, slug, display_order)
VALUES ('c0000000-0000-4000-8000-000000000001', 'Điện thoại', 'smartphones', 1);

INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES
  ('11111111-1111-4111-8111-111111111111', 'shopee', 'shop_1', 'Apple Flagship Store', 'apple-flagship-store', true),
  -- A Vietnamese store name, marked lang="vi" on en pages (DOS/Rate#720).
  ('11111111-1111-4111-8111-111111111112', 'tiki', 'shop_2', 'Cửa Hàng Điện Thoại Hà Nội', 'cua-hang-dien-thoai-ha-noi', true),
  -- Its listing query fails on purpose (FAULT_MARKERS in scripts/e2e/run.mjs).
  ('eeeeeeee-eeee-4eee-8eee-eeeeeeeefa17', 'shopee', 'shop_fault', 'Faulty Listings Store', 'faulty-listings-store', false);

-- DOSafe scores on both sides of the shared risk cut-off, with real DOSafe
-- threat_intel provenance and no reviews: a 4/100 store is not a scam warning
-- and 0 reviews is not "100% authentic"; a 60/100 store is (DOS/Rate#1140, #4817).
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official, risk_score, entity_hash)
VALUES
  ('11111111-1111-4111-8111-111111111140', 'shopee', 'shop_low_risk', 'Low Risk Store', 'low-risk-store', true, 4, 'e2e_dosafe_low_risk_4'),
  ('11111111-1111-4111-8111-111111111160', 'shopee', 'shop_high_risk', 'High Risk Store', 'high-risk-store', false, 60, 'e2e_dosafe_high_risk_60');

INSERT INTO dosafe.threat_intel (entity_hash, risk_score, category, source)
VALUES
  ('e2e_dosafe_low_risk_4', 4, 'clean', 'dosafe'),
  ('e2e_dosafe_high_risk_60', 60, 'scam', 'dosafe');

-- Unclustered crawled listings so v_products_with_merchant_trust exposes real
-- DOSafe threat_source provenance without affecting any master product or deals.
INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, price_current, url, cluster_id, created_at)
VALUES
  ('33333333-3333-4333-8333-333333331140', '11111111-1111-4111-8111-111111111140', 'shopee', 'e2e_dosafe_low_4',
   'E2E Low Risk Reference Item', 'c0000000-0000-4000-8000-000000000001', 1000000,
   'https://shopee.vn/e2e-dosafe-low-4', NULL, timestamptz '2026-01-01 00:00:00+00'),
  ('33333333-3333-4333-8333-333333331160', '11111111-1111-4111-8111-111111111160', 'shopee', 'e2e_dosafe_high_60',
   'E2E High Risk Reference Item', 'c0000000-0000-4000-8000-000000000001', 1000000,
   'https://shopee.vn/e2e-dosafe-high-60', NULL, timestamptz '2026-01-01 00:00:00+00');

INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, ram_gb, storage_gb, screen_size_inch, battery_mah, has_5g,
   min_price, max_price, merchant_count, status, metadata)
VALUES
  ('22222222-2222-4222-8222-222222222221', 'c0000000-0000-4000-8000-000000000001', 'Apple', 'iPhone 16 Pro Max',
   'apple_iphone_16_pro_max_256gb', 'iPhone 16 Pro Max 256GB', 'iphone-16-pro-max-256gb', 8, 256, 6.9, 4685, true,
   28990000, 31990000, 2, 'published', '{"category_slug": "smartphones"}'),
  ('22222222-2222-4222-8222-222222222222', 'c0000000-0000-4000-8000-000000000001', 'Samsung', 'Galaxy S25 Ultra',
   'samsung_galaxy_s25_ultra_256gb', 'Galaxy S25 Ultra 256GB', 'samsung-galaxy-s25-ultra-256gb', 12, 256, 6.9, 5000, true,
   26490000, 27990000, 1, 'published', '{"category_slug": "smartphones"}');

INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, brand, price_current, price_original, url, cluster_id)
VALUES
  ('33333333-3333-4333-8333-333333333331', '11111111-1111-4111-8111-111111111111', 'shopee', 'item_1',
   'iPhone 16 Pro Max 256GB VN/A', 'c0000000-0000-4000-8000-000000000001', 'Apple', 28990000, 34990000,
   'https://shopee.vn/item-1', '22222222-2222-4222-8222-222222222221'),
  ('33333333-3333-4333-8333-333333333332', '11111111-1111-4111-8111-111111111112', 'tiki', 'item_2',
   'iPhone 16 Pro Max 256GB chính hãng', 'c0000000-0000-4000-8000-000000000001', 'Apple', 31990000, 34990000,
   'https://tiki.vn/item-2', '22222222-2222-4222-8222-222222222221'),
  ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111112', 'tiki', 'item_3',
   'Samsung Galaxy S25 Ultra 256GB', 'c0000000-0000-4000-8000-000000000001', 'Samsung', 26490000, 33990000,
   'https://tiki.vn/item-3', '22222222-2222-4222-8222-222222222222');

-- The Apple Flagship Store has a stored review risk and no DOSafe score: a seller with a
-- real score, so the deal radar may call its cheaper offer a genuine deal; with no score
-- at all it could not (DOS/Rate#1484). Its DOSafe score stays unknown (DOS/Rate#1479).
UPDATE rate.merchants
SET review_risk_score = 8,
    review_risk_breakdown = '{"total_reviews": 12, "authentic_count": 11, "coin_spam_count": 1, "seeding_fake_count": 0, "sabotage_or_bombing_count": 0, "suspicious_ratio_pct": 8}'
WHERE id = '11111111-1111-4111-8111-111111111111';

INSERT INTO rate.price_history (product_id, price, price_original, recorded_at)
SELECT p.id, p.price_current + d.days * 100000, p.price_original, now() - make_interval(days => d.days)
FROM rate.products p
CROSS JOIN (VALUES (0), (7), (14), (30)) AS d(days);

INSERT INTO rate.reviews (id, product_id, author_name, rating_star, comment, reviewer_type, platform_created_at)
VALUES
  ('44444444-4444-4444-8444-444444444441', '33333333-3333-4333-8333-333333333331', 'Minh', 5,
   'Máy dùng rất mượt, pin trâu suốt cả ngày, camera chụp đêm đẹp.', 'user', now() - interval '3 days'),
  ('44444444-4444-4444-8444-444444444442', '33333333-3333-4333-8333-333333333331', 'Lan Phương', 4,
   'Màn hình đẹp, hơi nóng khi chơi game lâu nhưng vẫn ổn.', 'user', now() - interval '5 days'),
  ('44444444-4444-4444-8444-444444444443', '33333333-3333-4333-8333-333333333333', 'Huy', 5,
   'Bút S Pen tiện, zoom 100x rõ hơn mong đợi.', 'user', now() - interval '2 days');

-- A Vietnamese variant name, marked lang="vi" on en pages (DOS/Rate#720).
UPDATE rate.reviews SET variation = 'Xanh Mòng Két'
WHERE id = '44444444-4444-4444-8444-444444444442';

INSERT INTO rate.review_flags (review_id, verdict, include_in_rating, detector, detector_version, input_hash)
SELECT id, 'authentic', true, 'e2e-seed', 'v1', 'seed-' || id FROM rate.reviews;

SELECT rate.refresh_master_product_rating(id) FROM rate.master_products;

-- A published phone whose price history read fails on purpose (FAULT_RULES in
-- scripts/e2e/run.mjs); everything else about it reads normally.
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, metadata)
VALUES ('22222222-2222-4222-8222-22222222fa17', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Price Fault Phone',
  'e2e_price_fault_phone', 'E2E Price Fault Phone', 'e2e-price-fault-phone', 1000000, 1000000, 1, 'published',
  '{"category_slug": "smartphones"}');
-- Sold by its own merchant, so no other seeded profile reads its history.
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES ('dddddddd-dddd-4ddd-8ddd-ddddddddfa17', 'shopee', 'shop_price_fault', 'Price Fault Store', 'price-fault-store', false);
INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, price_current, url, cluster_id)
VALUES ('cccccccc-cccc-4ccc-8ccc-ccccccccfa17', 'dddddddd-dddd-4ddd-8ddd-ddddddddfa17', 'shopee', 'item_fault',
  'E2E Price Fault Phone', 'c0000000-0000-4000-8000-000000000001', 1000000, 'https://shopee.vn/item-fault',
  '22222222-2222-4222-8222-22222222fa17');

-- A store with no data at all: no DOSafe score (risk_score left at its
-- default 0, no metadata), no reviews and no stored combined score. It has no
-- trust score, not "high trust 100/100", even as an Official Mall, whose
-- review baseline is 0 (DOS/Rate#1484).
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official, follower_count)
VALUES ('11111111-1111-4111-8111-111111111484', 'shopee', 'shop_no_data', 'No Data Store', 'no-data-store', true, 900000);

-- 1100 small merchants push the directory past PostgREST's 1000-row cap, and
-- "Last Ranked Shop" sorts after all of them (fewest followers), so an unpaged
-- merchants read always drops it.
INSERT INTO rate.merchants (platform, platform_shop_id, name, slug, follower_count)
SELECT 'shopee', 'bulk_shop_' || g, 'Bulk Shop ' || g, 'bulk-shop-' || g, 1
FROM generate_series(1, 1100) AS g;
INSERT INTO rate.merchants (platform, platform_shop_id, name, slug, follower_count)
VALUES ('shopee', 'last_ranked_shop', 'Last Ranked Shop', 'last-ranked-shop', 0);

-- A phone with 1050 offers past PostgREST's 1000-row cap: 1000 on Shopee from
-- Many Offers Store at 1,000,000 plus 50 on Lazada at 1,200,000 (1.2x median,
-- inside the credible spread band) so a truncated (price-ordered) read loses
-- the whole cross-platform price spread (#366, #4115, #4262).
-- Many Offers Store also carries 50 unclustered listings (1050 total) so the
-- merchant endpoint still exercises paging past 1000 listings.
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa1050', 'shopee', 'shop_many_offers', 'Many Offers Store', 'many-offers-store', false),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa1051', 'lazada', 'shop_many_offers_lzd', 'Many Offers Lazada', 'many-offers-lazada', false);
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, metadata)
VALUES ('22222222-2222-4222-8222-222222221050', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Many Offers Phone',
  'e2e_many_offers_phone', 'E2E Many Offers Phone', 'e2e-many-offers-phone', 1000000, 1200000, 2, 'published',
  '{"category_slug": "smartphones"}');
INSERT INTO rate.products (merchant_id, platform, platform_item_id, title, category_id, price_current, url, cluster_id)
SELECT
  CASE WHEN g <= 1000 THEN 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa1050'::uuid ELSE 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa1051'::uuid END,
  CASE WHEN g <= 1000 THEN 'shopee' ELSE 'lazada' END,
  'many_' || g, 'E2E Many Offers Phone #' || g,
  'c0000000-0000-4000-8000-000000000001', CASE WHEN g <= 1000 THEN 1000000 ELSE 1200000 END,
  CASE WHEN g <= 1000 THEN 'https://shopee.vn/many-' || g ELSE 'https://lazada.vn/many-' || g END,
  '22222222-2222-4222-8222-222222221050'
FROM generate_series(1, 1050) AS g;
INSERT INTO rate.products (merchant_id, platform, platform_item_id, title, price_current, url)
SELECT 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa1050', 'shopee', 'many_extra_' || g, 'Phụ kiện thử nghiệm #' || g,
  1500000, 'https://shopee.vn/many-extra-' || g
FROM generate_series(1, 50) AS g;
-- Its only review and review analysis sit on the last-inserted listing, which an
-- unpaged listing-id read (insertion order, capped at 1000) never reaches.
INSERT INTO rate.reviews (product_id, author_name, rating_star, comment, reviewer_type)
SELECT id, 'Khoa', 5, 'Review past the 1000-row listing cap.', 'user'
FROM rate.products WHERE platform_item_id = 'many_1050';
INSERT INTO rate.review_analysis (product_id, total_reviews_analyzed, authenticity_score, ai_summary)
SELECT id, 7, 90, 'E2E analysis past the 1000-row listing cap.'
FROM rate.products WHERE platform_item_id = 'many_1050';

-- A merchant with 250 listings: reads that pass every listing id to one in.()
-- would exceed the request-line limit the E2E proxy enforces. Its newest review
-- sits on the last listing, so it shows only if every chunk is read.
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbb250', 'shopee', 'shop_bulk', 'Bulk Listings Store', 'bulk-listings-store', false);
INSERT INTO rate.products (merchant_id, platform, platform_item_id, title, price_current, url)
SELECT 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbb250', 'shopee', 'bulk_' || g, 'Phụ kiện số ' || g, 100000 + g, 'https://shopee.vn/bulk-' || g
FROM generate_series(1, 250) AS g;
INSERT INTO rate.reviews (product_id, author_name, rating_star, comment, reviewer_type)
SELECT id, 'Thảo', 4, 'Đóng gói cẩn thận, giao nhanh.', 'user'
FROM rate.products WHERE platform_item_id = 'bulk_250';

-- 120 old reviews flagged as seeding, more than the newest-60 sample the home
-- page shows: platform-wide verdict counts must include all of them
-- (DOS/Rate#455). They are older than every other review, so they only fill
-- recent-review slots the other seeded reviews leave free.
INSERT INTO rate.reviews (product_id, author_name, rating_star, comment, reviewer_type, created_at)
SELECT id, 'Seeder', 5, 'Sản phẩm tốt tuyệt vời ' || platform_item_id, 'user', now() - interval '60 days'
FROM rate.products
WHERE platform_item_id IN (SELECT 'bulk_' || g FROM generate_series(1, 120) AS g);
INSERT INTO rate.review_flags (review_id, verdict, fake_probability, detector, detector_version, input_hash, include_in_rating, flag_category)
SELECT r.id, 'fake', 0.95, 'e2e', '1', 'e2e-' || r.id, false, 'seeding_fake'
FROM rate.reviews r WHERE r.author_name = 'Seeder';

-- 1100 recent observations at 1,000,000 on one many-offers listing, plus an
-- all-time low (500,000) and high (3,000,000) recorded before them: the
-- product's lowest/highest ever must come from the whole history, not the
-- newest 1000 rows (DOS/Rate#464).
INSERT INTO rate.price_history (product_id, price, recorded_at)
SELECT id, 1000000, now() - (g || ' minutes')::interval
FROM rate.products, generate_series(1, 1100) AS g
WHERE platform_item_id = 'many_1';
INSERT INTO rate.price_history (product_id, price, recorded_at)
SELECT id, v.price, now() - v.age
FROM rate.products,
  (VALUES (500000, interval '90 days'), (3000000, interval '80 days')) AS v(price, age)
WHERE platform_item_id = 'many_1';

-- An earbuds category with 201 models: one more than a catalogue page holds,
-- so /earbuds needs a second page (DOS/Rate#466).
INSERT INTO rate.categories (id, name, slug, display_order)
VALUES ('c0000000-0000-4000-8000-000000000005', 'Tai nghe', 'earbuds', 5);
-- All 201 share one created_at on purpose: pages must still be disjoint,
-- which relies on search_master_products ordering by id last (DOS/Rate#469).
INSERT INTO rate.master_products
  (category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, metadata, created_at)
SELECT 'c0000000-0000-4000-8000-000000000005', 'E2E Audio', 'Bud ' || g, 'e2e_bud_' || g,
  'E2E Bud ' || lpad(g::text, 3, '0'), 'e2e-bud-' || lpad(g::text, 3, '0'), 500000, 500000, 0, 'published',
  '{"category_slug": "earbuds"}', timestamptz '2026-10-01 00:00:00+00'
FROM generate_series(1, 201) AS g;
-- One shared rating, so the leaderboard ranks them (unrated models are left
-- out) and every bud ties: past the 100 best-rated, only a search over the
-- whole category finds them (DOS/Rate#473).
UPDATE rate.master_products SET user_rating_weighted = 4
WHERE slug LIKE 'e2e-bud-%';

-- One bud stored with phone-shaped specs, as the AI enricher wrote them for
-- real earbuds: a 1 inch screen, 1GB RAM, 64GB ROM, microphones as cameras and
-- a 5G flag. Its page and card must show none of them (DOS/Rate#1142).
UPDATE rate.master_products
SET ram_gb = 1, storage_gb = 64, screen_size_inch = 1, has_5g = true,
  specifications = '{"category_slug": "earbuds",
    "display": {"size_inch": 1, "refresh_rate_hz": 60, "ppi": 300},
    "hardware": {"ram_gb": 1, "storage_gb": 64, "gpu": "E2E Audio Engine"},
    "camera": {"main_camera": "E2E Mic Array"},
    "cellular": {"has_5g": true},
    "battery": {"capacity_mah": 515},
    "multimedia": {"loudspeaker": "E2E 10.5mm driver", "audio_features": "E2E ANC"},
    "connectivity": {"bluetooth": "5.4"}}',
  key_specs = '{"screen": "1 inch", "camera": "E2E Mic Array", "ram": "1GB", "storage": "64GB", "battery": "515 mAh"}'
WHERE slug = 'e2e-bud-002';

-- A watch stored with a 5G flag, read through the smartwatch template: its
-- page must not show 5G (DOS/Rate#1142). There is no smartwatch category
-- row, so its category comes from metadata; a phone under /smartwatches now
-- 308s to /smartphones (DOS/Rate#1366), so the test needs a real watch.
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, screen_size_inch, battery_mah, has_5g,
   min_price, max_price, merchant_count, status, metadata, specifications)
VALUES ('22222222-2222-4222-8222-222222221366', NULL, 'Apple', 'Watch E2E Cellular', 'apple_watch_e2e_cellular',
  'Apple Watch E2E Cellular', 'apple-watch-e2e-cellular', 1.9, 300, true, 0, 0, 0, 'published',
  '{"category_slug": "smartwatches"}',
  '{"category_slug": "smartwatches", "display": {"size_inch": 1.9}, "cellular": {"has_5g": true},
    "battery": {"capacity_mah": 300}}');

-- A phone whose six 5-star reviews are mostly star-only, one of them a
-- sponsored post: the product page shows the star-distribution warning and a
-- disclosure badge, which must follow the active locale (DOS/Rate#566). Its
-- rating is never refreshed, so it stays off the leaderboard, and its reviews
-- are older than every other review, so they take no recent-review slot.
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES ('ffffffff-ffff-4fff-8fff-ffffffff0566', 'shopee', 'shop_review_labels', 'Review Labels Store', 'review-labels-store', false);
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, metadata)
VALUES ('22222222-2222-4222-8222-222222220566', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Review Labels Phone',
  'e2e_review_labels_phone', 'E2E Review Labels Phone', 'e2e-review-labels-phone', 3000000, 3000000, 1, 'published',
  '{"category_slug": "smartphones"}');
INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, price_current, url, cluster_id)
VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccc0566', 'ffffffff-ffff-4fff-8fff-ffffffff0566', 'shopee', 'item_review_labels',
  'E2E Review Labels Phone', 'c0000000-0000-4000-8000-000000000001', 3000000, 'https://shopee.vn/item-review-labels',
  '22222222-2222-4222-8222-222222220566');
INSERT INTO rate.reviews (product_id, author_name, rating_star, comment, reviewer_type, platform_created_at, created_at)
SELECT 'cccccccc-cccc-4ccc-8ccc-cccccccc0566', v.author, 5, v.comment, 'user',
  now() - interval '100 days', now() - interval '100 days'
FROM (VALUES
  ('Labels 1', 'Máy được tài trợ, dùng rất mượt và pin trâu cả ngày.'),
  ('Labels 2', 'Tốt'), ('Labels 3', 'Ok'), ('Labels 4', 'Rất tốt'), ('Labels 5', 'Đẹp'), ('Labels 6', 'Ổn')
) AS v(author, comment);
INSERT INTO rate.review_flags (review_id, verdict, include_in_rating, detector, detector_version, input_hash)
SELECT id, 'authentic', true, 'e2e-seed', 'v1', 'seed-' || id
FROM rate.reviews WHERE product_id = 'cccccccc-cccc-4ccc-8ccc-cccccccc0566';
-- The analyzer's Vietnamese template texts, which the product page shows in
-- the active locale (DOS/Rate#647).
UPDATE rate.review_flags SET reason = 'Đánh giá chi tiết, hợp lệ từ người dùng thực tế.'
WHERE review_id IN (SELECT id FROM rate.reviews WHERE product_id = 'cccccccc-cccc-4ccc-8ccc-cccccccc0566');
INSERT INTO rate.review_analysis (product_id, total_reviews_analyzed, authenticity_score, pros, ai_summary)
VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccc0566', 6, 95, ARRAY['Nhận phản hồi tích cực từ người dùng thực tế'],
  'Đã phân tích 6 đánh giá: giữ lại 6 đánh giá thực chất (điểm JReviews có trọng số: 5/5★) và loại bỏ 0 đánh giá rác/nhận xu/seeding/bom hàng khỏi điểm tổng.');

-- A store selling one listing of a published model (E2E Bud 001, which has no
-- other offer) and one of a draft phone. The draft has no product page, so the
-- profile must not link it (DOS/Rate#769). The draft listing's review, older
-- than every other review, covers the recent-review link too.
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES ('ffffffff-ffff-4fff-8fff-ffffffff0769', 'shopee', 'shop_draft_links', 'Draft Links Store', 'draft-links-store', false);
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, metadata)
VALUES
  ('22222222-2222-4222-8222-222222220769', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Draft Phone',
   'e2e_draft_phone', 'E2E Draft Phone', 'e2e-draft-phone', 4000000, 4000000, 1, 'draft',
   '{"category_slug": "smartphones"}');
-- The listing has a picture, so the profile renders a thumbnail (DOS/Rate#789).
-- Its stored images start with "[object Object]", as some crawled TGDD rows
-- do; the thumbnail must use the first real URL (DOS/Rate#810).
INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, brand, price_current, url, cluster_id, images)
SELECT 'cccccccc-cccc-4ccc-8ccc-ccccccc07691', 'ffffffff-ffff-4fff-8fff-ffffffff0769', 'shopee', 'item_draft_links_public',
  'E2E Bud 001 chính hãng', 'c0000000-0000-4000-8000-000000000005', 'E2E Audio', 500000,
  'https://shopee.vn/item-draft-links-public', id,
  ARRAY['[object Object]', '/img/devices/apple-airpods-pro-3-usb-c.jpg']
FROM rate.master_products WHERE slug = 'e2e-bud-001';
INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, price_current, url, cluster_id)
VALUES ('cccccccc-cccc-4ccc-8ccc-ccccccc07692', 'ffffffff-ffff-4fff-8fff-ffffffff0769', 'shopee', 'item_draft_links_draft',
  'E2E Draft Phone chính hãng', 'c0000000-0000-4000-8000-000000000001', 4000000,
  'https://shopee.vn/item-draft-links-draft', '22222222-2222-4222-8222-222222220769');
INSERT INTO rate.reviews (product_id, author_name, rating_star, comment, reviewer_type, platform_created_at, created_at)
VALUES ('cccccccc-cccc-4ccc-8ccc-ccccccc07692', 'Draft Links', 4, 'Máy dùng ổn, giao hàng nhanh.', 'user',
  now() - interval '120 days', now() - interval '120 days');

-- Stores and phones with long and medium names: their titles must still fit a
-- search result, name first (DOS/Rate#782). The long ones exercise the cut
-- name, the medium ones the short forms that keep the score or the price. The
-- phones have no offers and no reviews, so they stay off the deals and the
-- leaderboard, and their old created_at keeps them last in default orderings.
-- The medium-name store has a real DOSafe threat_intel score, so its title
-- keeps a trust score; a store with no data has none (DOS/Rate#1484, #4817).
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official, risk_score, entity_hash)
VALUES
  ('ffffffff-ffff-4fff-8fff-ffffffff0782', 'shopee', 'shop_long_name',
   'Cửa Hàng Ủy Quyền Chính Hãng Điện Thoại Di Động Toàn Quốc', 'long-name-store', false, 0, NULL),
  ('ffffffff-ffff-4fff-8fff-ffffffff0783', 'shopee', 'shop_medium_name',
   'Cửa Hàng Điện Thoại Chính Hãng Hà Nội 24h', 'medium-name-store', false, 12, 'e2e_dosafe_medium_name_12');
INSERT INTO dosafe.threat_intel (entity_hash, risk_score, category, source)
VALUES ('e2e_dosafe_medium_name_12', 12, 'clean', 'dosafe');
INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, price_current, url, cluster_id, created_at)
VALUES
  ('33333333-3333-4333-8333-333333330783', 'ffffffff-ffff-4fff-8fff-ffffffff0783', 'shopee', 'e2e_dosafe_med_12',
   'E2E Medium Name Reference Item', 'c0000000-0000-4000-8000-000000000001', 1000000,
   'https://shopee.vn/e2e-dosafe-med-12', NULL, timestamptz '2026-01-01 00:00:00+00');
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, metadata, created_at)
VALUES
  ('22222222-2222-4222-8222-222222220782', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Fold Long',
   'e2e_long_name_phone', 'E2E Galaxy Z Fold7 Ultra Limited Edition 1TB Crafted Black Titanium',
   'e2e-long-name-phone', 52990000, 52990000, 0, 'published', '{"category_slug": "smartphones"}',
   timestamptz '2026-01-01 00:00:00+00'),
  ('22222222-2222-4222-8222-222222220783', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Flip Medium',
   'e2e_medium_name_phone', 'E2E Galaxy Z Flip7 Olympic Edition 512GB',
   'e2e-medium-name-phone', 29990000, 29990000, 0, 'published', '{"category_slug": "smartphones"}',
   timestamptz '2026-01-01 00:00:00+00');

-- A phone whose cheapest listing is a bait price, 1,250,000: under 40% of
-- the others' lower median (3,140,000) and above the 1,200,000 accessory
-- floor (see bait-price.spec.ts). It must not set the "from" price and is labelled
-- (DOS/Rate#797). Its stored min_price is 3,030,000, what
-- rate.refresh_master_market_stats writes since DOS-Me 20261024060000
-- (DOS/Rate#802): every page reads the stored stats (DOS/Rate#1141). Old created_at keeps it last in default orderings. Four
-- short-named stores of its own keep the other merchants' cards unchanged.
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES
  ('ffffffff-ffff-4fff-8fff-ffffffff7971', 'lazada', 'shop_bait_1', 'Bait Shop', 'bait-shop', false),
  ('ffffffff-ffff-4fff-8fff-ffffffff7972', 'shopee', 'shop_bait_2', 'Fair Shop', 'fair-shop', false),
  ('ffffffff-ffff-4fff-8fff-ffffffff7973', 'shopee', 'shop_bait_3', 'Plain Shop', 'plain-shop', false),
  ('ffffffff-ffff-4fff-8fff-ffffffff7974', 'tiki', 'shop_bait_4', 'Quiet Shop', 'quiet-shop', false);
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, metadata, created_at)
VALUES ('22222222-2222-4222-8222-222222220797', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Bait Price Phone',
  'e2e_bait_price_phone', 'E2E Bait Price Phone', 'e2e-bait-price-phone', 3030000, 3690000, 4, 'published',
  '{"category_slug": "smartphones"}', timestamptz '2026-01-01 00:00:00+00');
INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, price_current, url, cluster_id)
VALUES
  ('cccccccc-cccc-4ccc-8ccc-ccccccc07971', 'ffffffff-ffff-4fff-8fff-ffffffff7971', 'lazada', '7970797',
   'E2E Bait Price Phone chính hãng', 'c0000000-0000-4000-8000-000000000001', 1250000,
   'https://www.lazada.vn/products/e2e-bait-price-phone-i7970797.html', '22222222-2222-4222-8222-222222220797'),
  ('cccccccc-cccc-4ccc-8ccc-ccccccc07972', 'ffffffff-ffff-4fff-8fff-ffffffff7973', 'shopee', 'item_bait_2',
   'E2E Bait Price Phone', 'c0000000-0000-4000-8000-000000000001', 3030000,
   'https://shopee.vn/bait-2', '22222222-2222-4222-8222-222222220797'),
  ('cccccccc-cccc-4ccc-8ccc-ccccccc07973', 'ffffffff-ffff-4fff-8fff-ffffffff7974', 'tiki', 'item_bait_3',
   'E2E Bait Price Phone', 'c0000000-0000-4000-8000-000000000001', 3140000,
   'https://tiki.vn/bait-3', '22222222-2222-4222-8222-222222220797'),
  ('cccccccc-cccc-4ccc-8ccc-ccccccc07974', 'ffffffff-ffff-4fff-8fff-ffffffff7972', 'shopee', 'item_bait_4',
   'E2E Bait Price Phone', 'c0000000-0000-4000-8000-000000000001', 3690000,
   'https://shopee.vn/bait-4', '22222222-2222-4222-8222-222222220797');

-- A phone with one review excluded from the score as coin-farming spam, shown
-- set apart on the product page: its text must still meet 4.5:1 contrast
-- (DOS/Rate#811). Its rating is never refreshed, so it stays off the
-- leaderboard, and its reviews are older than every other review.
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES ('ffffffff-ffff-4fff-8fff-ffffffff0811', 'shopee', 'shop_excluded_review', 'Excluded Review Store', 'excluded-review-store', false);

-- One long unbroken store name: the merchant header wraps it instead of
-- pushing the page sideways on a phone (DOS/Rate#1472).
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES ('ffffffff-ffff-4fff-8fff-ffffffff1472', 'lazada', '1000118502', 'Didongthongminhchinhhang.vn', 'unbroken-name-store', false);
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, metadata)
VALUES ('22222222-2222-4222-8222-222222220811', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Excluded Review Phone',
  'e2e_excluded_review_phone', 'E2E Excluded Review Phone', 'e2e-excluded-review-phone', 3000000, 3000000, 1, 'published',
  '{"category_slug": "smartphones"}');
INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, price_current, url, cluster_id)
VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccc0811', 'ffffffff-ffff-4fff-8fff-ffffffff0811', 'shopee', 'item_excluded_review',
  'E2E Excluded Review Phone', 'c0000000-0000-4000-8000-000000000001', 3000000, 'https://shopee.vn/item-excluded-review',
  '22222222-2222-4222-8222-222222220811');
INSERT INTO rate.reviews (id, product_id, author_name, rating_star, comment, reviewer_type, platform_created_at, created_at)
VALUES
  ('44444444-4444-4444-8444-444444440811', 'cccccccc-cccc-4ccc-8ccc-cccccccc0811', 'Excluded 1', 5,
   'Sản phẩm tốt tuyệt vời, shop uy tín, giao nhanh nhận xu.', 'user', now() - interval '100 days', now() - interval '100 days'),
  ('44444444-4444-4444-8444-444444440812', 'cccccccc-cccc-4ccc-8ccc-cccccccc0811', 'Excluded 2', 4,
   'Máy chạy ổn, pin dùng được một ngày, màn hình hơi tối ngoài nắng.', 'user', now() - interval '100 days', now() - interval '100 days');
INSERT INTO rate.review_flags (review_id, verdict, fake_probability, detector, detector_version, input_hash, include_in_rating, flag_category, reason)
VALUES
  ('44444444-4444-4444-8444-444444440811', 'fake', 0.9, 'e2e', '1', 'e2e-0811', false, 'seeding_fake',
   'Bình luận mang tính chất nhận xu, không mô tả trải nghiệm.'),
  ('44444444-4444-4444-8444-444444440812', 'authentic', 0.05, 'e2e', '1', 'e2e-0812', true, null,
   'Đánh giá chi tiết, hợp lệ từ người dùng thực tế.');

-- Two published storage variants of one model, keyed brand:model:variant like
-- the importer's keys, a draft third and a lone model: the product page links
-- the published variants and marks the current one (DOS/Rate#1436). Their rating is
-- never refreshed, so they stay off the leaderboard.
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, storage_gb, min_price, max_price, merchant_count, status, metadata)
VALUES
  ('22222222-2222-4222-8222-222222221436', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Variant Phone',
   'e2e:variant-phone:128gb', 'E2E Variant Phone 128GB', 'e2e-variant-phone-128gb', 128, 9990000, 9990000, 1, 'published',
   '{"category_slug": "smartphones"}'),
  ('22222222-2222-4222-8222-222222221437', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Variant Phone',
   'e2e:variant-phone:256gb', 'E2E Variant Phone 256GB', 'e2e-variant-phone-256gb', 256, 11490000, 11490000, 1, 'published',
   '{"category_slug": "smartphones"}'),
  ('22222222-2222-4222-8222-222222221438', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Variant Phone',
   'e2e:variant-phone:512gb', 'E2E Variant Phone 512GB', 'e2e-variant-phone-512gb', 512, 13990000, 13990000, 1, 'draft',
   '{"category_slug": "smartphones"}'),
  -- A brand:model:variant key with no other published variant: no links.
  ('22222222-2222-4222-8222-222222221439', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Solo Phone',
   'e2e:solo-phone:128gb', 'E2E Solo Phone 128GB', 'e2e-solo-phone-128gb', 128, 7990000, 7990000, 1, 'published',
   '{"category_slug": "smartphones"}');

-- A listing on the budget merchant page shows a device photo with sized
-- renditions, so perf-budget.spec's full-size JPEG check covers that page
-- (DOS/Rate#1500). The product page shows no listing images.
UPDATE rate.products SET images = ARRAY['/img/devices/apple-iphone-16-pro-max-256gb.jpg']
WHERE id = '33333333-3333-4333-8333-333333333331';

-- Aggregated pros and cons on iPhone 16 Pro Max (DOS/Rate#1624, design 7.1):
-- 6 'ai' pros (4 on battery, 2 on camera), 2 'ai' cons, and 1 'code' row that
-- 'ai' supersedes; Galaxy S25 Ultra keeps none, so both states are tested.
INSERT INTO rate.product_points
  (id, master_id, criterion_key, kind, label, support, reviewer_count, has_expert, method, updated_at)
VALUES
  ('77777777-7777-4777-8777-777777771601', '22222222-2222-4222-8222-222222222221', 'camera', 'pro',
   'Ảnh chụp đêm rõ nét, ít nhiễu', 14.50, 18, false, 'ai', timestamptz '2026-10-31 12:00:00+07'),
  ('77777777-7777-4777-8777-777777771602', '22222222-2222-4222-8222-222222222221', 'battery', 'pro',
   'Pin dùng trọn một ngày dài', 12.20, 15, false, 'ai', timestamptz '2026-10-31 12:00:00+07'),
  ('77777777-7777-4777-8777-777777771603', '22222222-2222-4222-8222-222222222221', 'camera', 'pro',
   'Quay video chống rung rất mượt', 9.80, 12, false, 'ai', timestamptz '2026-10-31 12:00:00+07'),
  ('77777777-7777-4777-8777-777777771604', '22222222-2222-4222-8222-222222222221', 'battery', 'pro',
   'Sạc qua cổng USB-C ổn định', 8.10, 10, false, 'ai', timestamptz '2026-10-31 12:00:00+07'),
  ('77777777-7777-4777-8777-777777771605', '22222222-2222-4222-8222-222222222221', 'battery', 'pro',
   'Ít tụt phần trăm khi để chờ', 6.40, 8, false, 'ai', timestamptz '2026-10-31 12:00:00+07'),
  ('77777777-7777-4777-8777-777777771606', '22222222-2222-4222-8222-222222222221', 'battery', 'pro',
   'Tối ưu điện năng khi xem phim', 4.20, 5, false, 'ai', timestamptz '2026-10-31 12:00:00+07'),
  ('77777777-7777-4777-8777-777777771607', '22222222-2222-4222-8222-222222222221', 'battery', 'con',
   'Sạc đầy mất gần 90 phút', 5.60, 7, false, 'ai', timestamptz '2026-10-31 12:00:00+07'),
  ('77777777-7777-4777-8777-777777771608', '22222222-2222-4222-8222-222222222221', 'value', 'con',
   'Giá niêm yết cao, ít đợt giảm sâu', 3.90, 4, false, 'ai', timestamptz '2026-10-31 12:00:00+07'),
  ('77777777-7777-4777-8777-777777771609', '22222222-2222-4222-8222-222222222221', 'battery', 'pro',
   'Dòng code dự phòng khi chưa có ai', 25.00, 30, false, 'code', timestamptz '2026-10-30 12:00:00+07');

-- Single-SKU smartwatch with variant_name, colors, hero photo, 0 verified reviews
-- (stored 4.9 prior), no expert score, no criteria scores, and 3 in-stock + 1
-- out-of-stock offer (DOS/Rate#1945).
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official, follower_count)
VALUES
  ('ffffffff-ffff-4fff-8fff-ffffffff1941', 'shopee', 'shop_hero_1945_1', 'Watch Store One', 'watch-store-one', true, 0),
  ('ffffffff-ffff-4fff-8fff-ffffffff1942', 'lazada', 'shop_hero_1945_2', 'Watch Store Two', 'watch-store-two', true, 0),
  ('ffffffff-ffff-4fff-8fff-ffffffff1943', 'tiki', 'shop_hero_1945_3', 'Watch Store Three', 'watch-store-three', false, 0),
  ('ffffffff-ffff-4fff-8fff-ffffffff1944', 'shopee', 'shop_hero_1945_4', 'Watch Store Out', 'watch-store-out', false, 0);

INSERT INTO rate.master_products
  (id, category_id, brand, model, variant_name, model_key, name, slug, screen_size_inch, battery_mah,
   images, thumbnail, colors, min_price, max_price, merchant_count, user_rating_weighted, authentic_review_count,
   status, metadata, created_at, updated_at)
VALUES
  ('22222222-2222-4222-8222-222222221945', NULL, 'Apple', 'Hero Watch E2E', '49mm 64GB',
   'apple:hero-watch-e2e:49mm-64gb', 'Apple Watch Ultra 2 49mm 64GB E2E', 'e2e-hero-watch-49mm-64gb',
   1.92, 564, ARRAY['/img/devices/apple-iphone-16-pro-max-256gb.jpg'],
   '/img/devices/apple-iphone-16-pro-max-256gb.jpg', ARRAY['Titan Tự Nhiên', 'Titan Đen'],
   18990000, 21990000, 3, 4.9, 0, 'published', '{"category_slug": "smartwatches"}',
   timestamptz '2026-01-01 00:00:00+00', timestamptz '2026-01-01 00:00:00+00');

INSERT INTO rate.products
  (id, merchant_id, platform, platform_item_id, title, brand, price_current, url, cluster_id, availability)
VALUES
  ('cccccccc-cccc-4ccc-8ccc-ccccccc19451', 'ffffffff-ffff-4fff-8fff-ffffffff1941', 'shopee', 'hero_1945_1',
   'Apple Watch Ultra 2 49mm 64GB E2E Shop 1', 'Apple', 18990000, 'https://shopee.vn/hero-1945-1',
   '22222222-2222-4222-8222-222222221945', 'in_stock'),
  ('cccccccc-cccc-4ccc-8ccc-ccccccc19452', 'ffffffff-ffff-4fff-8fff-ffffffff1942', 'lazada', 'hero_1945_2',
   'Apple Watch Ultra 2 49mm 64GB E2E Shop 2', 'Apple', 19990000, 'https://lazada.vn/hero-1945-2',
   '22222222-2222-4222-8222-222222221945', 'in_stock'),
  ('cccccccc-cccc-4ccc-8ccc-ccccccc19453', 'ffffffff-ffff-4fff-8fff-ffffffff1943', 'tiki', 'hero_1945_3',
   'Apple Watch Ultra 2 49mm 64GB E2E Shop 3', 'Apple', 21990000, 'https://tiki.vn/hero-1945-3',
   '22222222-2222-4222-8222-222222221945', 'in_stock'),
  ('cccccccc-cccc-4ccc-8ccc-ccccccc19454', 'ffffffff-ffff-4fff-8fff-ffffffff1944', 'shopee', 'hero_1945_4',
   'Apple Watch Ultra 2 49mm 64GB E2E Out', 'Apple', 17990000, 'https://shopee.vn/hero-1945-4',
   '22222222-2222-4222-8222-222222221945', 'out_of_stock');

-- Edited community review + crawled seller_reply rendering (DOS/Rate#1941).
INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug, is_official)
VALUES ('ffffffff-ffff-4fff-8fff-ffffffff1940', 'shopee', 'shop_review_reply_1941', 'Reply Test Store', 'reply-test-store', true);

INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, metadata)
VALUES ('22222222-2222-4222-8222-222222221941', 'c0000000-0000-4000-8000-000000000001', 'E2E', 'Review Reply Phone',
  'e2e_review_reply_phone', 'E2E Review Reply Phone', 'e2e-review-reply-phone', 9000000, 9000000, 1, 'published',
  '{"category_slug": "smartphones"}');

INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, category_id, price_current, url, cluster_id)
VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccc1941', 'ffffffff-ffff-4fff-8fff-ffffffff1940', 'shopee', 'item_review_reply_1941',
  'E2E Review Reply Phone', 'c0000000-0000-4000-8000-000000000001', 9000000, 'https://shopee.vn/item-review-reply-1941',
  '22222222-2222-4222-8222-222222221941');

INSERT INTO rate.reviews
  (id, product_id, platform_review_id, author_name, rating_star, comment, verdict, variation, origin, reviewer_type, criteria_ratings, criteria_version, edited_at, seller_reply, seller_reply_at, platform_created_at, created_at)
VALUES
  ('44444444-4444-4444-8444-444444441941', 'cccccccc-cccc-4ccc-8ccc-cccccccc1941', 'rate_comm_1941', 'Hải Đăng', 5,
   'Máy mượt, pin dùng trọn ngày không cần sạc thêm.', 'Máy mượt, pin dùng trọn ngày không cần sạc thêm.', '256GB Đen',
   'community', 'user', '{"display":5,"performance":4.5,"camera":4,"battery":5,"value":4}'::jsonb, 1,
   timestamptz '2026-11-20T08:00:00Z', NULL, NULL,
   timestamptz '2026-11-19T08:00:00Z', timestamptz '2026-11-19T08:00:00Z'),
  ('44444444-4444-4444-8444-444444441942', 'cccccccc-cccc-4ccc-8ccc-cccccccc1941', 'e2e_crawl_1942', 'Khách Hàng Shopee', 5,
   'Đóng gói kỹ, máy nguyên seal chính hãng, màn hình sáng đẹp.', NULL, '256GB Trắng',
   'crawl', 'user', '{}'::jsonb, NULL,
   NULL, 'Cảm ơn anh đã tin tưởng ủng hộ shop ạ! Chúc anh trải nghiệm tốt.', timestamptz '2026-11-18T10:30:00Z',
   timestamptz '2026-11-18T08:00:00Z', timestamptz '2026-11-18T08:00:00Z');

INSERT INTO rate.review_points (review_id, criterion_key, kind, body, position, method)
VALUES
  ('44444444-4444-4444-8444-444444441941', NULL, 'pro', 'Pin dùng trọn một ngày dài', 0, 'writer'),
  ('44444444-4444-4444-8444-444444441941', NULL, 'con', 'Hộp không kèm củ sạc', 0, 'writer');

INSERT INTO rate.review_flags (review_id, verdict, include_in_rating, detector, detector_version, input_hash)
SELECT id, 'authentic', true, 'e2e-seed', 'v1', 'seed-' || id
FROM rate.reviews WHERE product_id = 'cccccccc-cccc-4ccc-8ccc-cccccccc1941';


-- A real-estate project whose official website is one long unbroken string: at 375px it
-- must wrap inside its spec row instead of widening the page (DOS/Rate#2233).
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count, status, entity_type, metadata, specifications, created_at, updated_at)
VALUES ('22222222-2222-4222-8222-222222222233', (SELECT id FROM rate.categories WHERE slug = 'real-estate-projects'), 'E2E Land', 'Long Website Project',
  'e2e-land:long-website-project:standard', 'E2E Long Website Project', 'e2e-long-website-project', 0, 0, 0, 'published', 'place',
  '{"category_slug": "real-estate-projects"}',
  '{"category_slug": "real-estate-projects", "custom_fields": {"official_website": "https://www.vinhomescentralparkofficialwebsite.vn/du-an/e2e"}}',
  timestamptz '2026-01-01 00:00:00+00', timestamptz '2026-01-01 00:00:00+00');

-- Rated entities for the 5-star rule (DOS/Rate#2188). Expert scores are stored
-- on 0-5 and resolved to 0-10 for the API (3.1 -> 6.2, 4.2 -> 8.4, 4.3 -> 8.6),
-- and shown as stars only, so any "6.2" or "/10" on a page is a leak. They are
-- separate models (two tablets, a service, a place), dated 2026-01-01 so they
-- sort below the home page's newest cards: no other spec's product, leaderboard
-- rank or page size changes.
INSERT INTO rate.master_products
  (id, category_id, brand, model, model_key, name, slug, min_price, max_price, merchant_count,
   user_rating_weighted, authentic_review_count, expert_rating, status, metadata, created_at, updated_at)
VALUES
  ('22222222-2222-4222-8222-222222222187', NULL, 'E2E Tab', 'Rated Tablet A', 'e2e_tab_rated_tablet_a',
   'E2E Rated Tablet A', 'e2e-rated-tablet-a', 0, 0, 0, 2.4, 14, 3.1, 'published',
   '{"category_slug": "tablets"}',
   timestamptz '2026-01-01 00:00:00+00', timestamptz '2026-01-01 00:00:00+00'),
  ('22222222-2222-4222-8222-222222222186', NULL, 'E2E Tab', 'Rated Tablet B', 'e2e_tab_rated_tablet_b',
   'E2E Rated Tablet B', 'e2e-rated-tablet-b', 0, 0, 0, 2.8, 21, 4.2, 'published',
   '{"category_slug": "tablets"}',
   timestamptz '2026-01-01 00:00:00+00', timestamptz '2026-01-01 00:00:00+00'),
  ('22222222-2222-4222-8222-222222222188', NULL, 'E2E Cloud', 'Rated VPS', 'e2e_cloud_rated_vps',
   'E2E Rated VPS', 'e2e-rated-vps', 0, 0, 0, 2.6, 12, 4.3, 'published',
   '{"category_slug": "vps-hosting"}',
   timestamptz '2026-01-01 00:00:00+00', timestamptz '2026-01-01 00:00:00+00'),
  ('22222222-2222-4222-8222-222222222189', NULL, 'E2E Kitchen', 'Rated Restaurant', 'e2e_kitchen_rated_restaurant',
   'E2E Rated Restaurant', 'e2e-rated-restaurant', 0, 0, 0, 2.2, 9, 3.1, 'published',
   '{"category_slug": "restaurants"}',
   timestamptz '2026-01-01 00:00:00+00', timestamptz '2026-01-01 00:00:00+00');

-- Verified public business + approved linked rated listing for hermetic
-- /businesses and /businesses/[slug] SSR E2E coverage (DOS/Rate#3701).
-- Includes a hidden draft listing and a pending business to verify RLS and
-- public status filtering end-to-end without affecting any other spec.
INSERT INTO auth.users (id, email, email_confirmed_at, is_anonymous)
VALUES (
  '99999999-9999-4999-8999-999999993701',
  'e2e-business-seed@rate.example',
  timestamptz '2026-12-01 00:00:00+00',
  false
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO rate.businesses (
  id, slug, name, legal_name, primary_type, business_roles, country_code,
  website_url, primary_domain, description, verification_status,
  domain_verified_at, verified_at, verified_by, created_by, created_at, updated_at
)
VALUES
  (
    '11111111-1111-4111-8111-111111113701',
    'e2e-verified-retail-vn',
    'E2E Verified Retail Vietnam',
    'E2E Verified Retail Trading JSC',
    'seller',
    ARRAY['seller', 'distributor', 'service_provider']::text[],
    'VN',
    'https://e2e-retail.vn',
    'e2e-retail.vn',
    'Authorized E2E technology retailer and official warranty center anchored by its domain.',
    'verified',
    timestamptz '2026-12-01 00:00:00+00',
    timestamptz '2026-12-01 00:00:00+00',
    'e2e-seed',
    '99999999-9999-4999-8999-999999993701',
    timestamptz '2026-12-01 00:00:00+00',
    timestamptz '2026-12-01 00:00:00+00'
  ),
  (
    '11111111-1111-4111-8111-111111113702',
    'e2e-pending-business-vn',
    'E2E Pending Business Vietnam',
    'E2E Pending Trading LLC',
    'manufacturer',
    ARRAY['manufacturer', 'brand']::text[],
    'VN',
    'https://e2e-pending.vn',
    'e2e-pending.vn',
    'Unverified pending business that must stay hidden from public directory and profile routes.',
    'pending',
    NULL,
    NULL,
    NULL,
    '99999999-9999-4999-8999-999999993701',
    timestamptz '2026-12-01 00:00:00+00',
    timestamptz '2026-12-01 00:00:00+00'
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO rate.business_members (id, business_id, user_id, role, status)
VALUES (
  '22222222-2222-4222-8222-222222223701',
  '11111111-1111-4111-8111-111111113701',
  '99999999-9999-4999-8999-999999993701',
  'owner',
  'active'
)
ON CONFLICT (id) DO NOTHING;

-- Approved listing links master_product_id (leaving item_id NULL so enrichment
-- resolves the canonical variant slug /smartphones/iphone-16-pro-max-256gb,
-- stored min_price, and refreshed 4.5-star rating in both default and
-- --item-model E2E runs).
INSERT INTO rate.business_listings (
  id, business_id, item_id, master_product_id, merchant_id,
  listing_kind, relationship_role, title, category_slug, summary,
  website_url, province, price_vnd, status, reviewed_by, reviewed_at,
  created_by, created_at, updated_at
)
VALUES
  (
    '44444444-4444-4444-8444-444444443701',
    '11111111-1111-4111-8111-111111113701',
    NULL,
    '22222222-2222-4222-8222-222222222221',
    '11111111-1111-4111-8111-111111111111',
    'product',
    'authorized_seller',
    'iPhone 16 Pro Max 256GB Official VN/A',
    'smartphones',
    'Official Vietnamese warranty with nationwide service coverage.',
    'https://e2e-retail.vn/iphone-16-pro-max',
    'Ho Chi Minh City',
    28990000,
    'approved',
    'e2e-seed',
    timestamptz '2026-12-02 00:00:00+00',
    '99999999-9999-4999-8999-999999993701',
    timestamptz '2026-12-02 00:00:00+00',
    timestamptz '2026-12-02 00:00:00+00'
  ),
  (
    '44444444-4444-4444-8444-444444443702',
    '11111111-1111-4111-8111-111111113701',
    NULL,
    NULL,
    NULL,
    'service',
    'service_provider',
    'Hidden Draft E2E Listing',
    'repair-services',
    'Draft listing that must never leak to public visitors.',
    'https://e2e-retail.vn/draft-service',
    'Hanoi',
    990000,
    'draft',
    NULL,
    NULL,
    '99999999-9999-4999-8999-999999993701',
    timestamptz '2026-12-02 00:00:00+00',
    timestamptz '2026-12-02 00:00:00+00'
  )
ON CONFLICT (id) DO NOTHING;

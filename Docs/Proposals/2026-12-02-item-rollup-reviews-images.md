# Item roll-ups lag their variants: reviews, rating and image (DOS/Rate#2297)

Status: proposal for the DB owner. **No DDL is applied by this PR**; it holds the diagnosis, the SQL to review and the read-only counts. Found in the #2296 catalog audit (Production read-only SELECT, 2026-12-02).

## Diagnosis

`rate.items` carries `total_reviews`, `average_rating`, `images` and `thumbnail`, and the Item design (`2026-10-27-item-variant-listing-model.md`, 4.3, row "Ratings and reviews") says the review count and rating are "computed over **all** listings of the Item". Nothing writes them after the Item is created:

| Column                            | Who writes the **master**                                                                                                                                                                                                  | Who writes the **Item**                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `total_reviews`, `average_rating` | trigger `trg_products_sync_master_stats` on `rate.products` calls `rate.fn_sync_master_product_stats()`, which sets `total_reviews = SUM(rating_count)` and `average_rating = AVG(rating_star)` over the master's listings | **nobody.** `rate.refresh_item_stats(uuid)` (supabase/migrations `20261212183000_rate_m1_m2_items.sql`, and its Production definition) writes `min_price`, `max_price`, `price_variant_count`, `listing_count`, `unknown_variant_listing_count`, `merchant_count` and `status`, and delegates the pooled user rating to `refresh_item_rating` (`user_rating_weighted`, `authentic_review_count`). The two platform-count columns stay at their default 0. |
| `images`, `thumbnail`             | the importer at master creation (`entity-matcher.ts`), later crawls                                                                                                                                                        | copied from the first master only when the Item is created (the M1 backfill), and by the importer's seed sync for seeded Items (`backfill-specs.ts`). A master that gets its image after its Item exists never reaches the Item.                                                                                                                                                                                                                          |

Both gaps are in DB functions (`refresh_item_stats`), not in importer or web code: the importer only calls the existing RPCs (`refresh_master_market_stats`, which calls `refresh_item_stats`, and `refresh_item_stats` itself), and the web reads the columns (`item.authentic_review_count || item.total_reviews`, card images). So this is the DB owner's change; the importer needs none.

User-visible effect: an Item whose users wrote no review shows 0 reviews although its variants carry the platform rating counts (`lg-f50bg`: Item 0, variant 14,354; `samsung-galaxy-a08`: Item `total_reviews` 0, variants 28,404 platform ratings and 23 authentic reviews), and a card for an imageless Item shows the placeholder while a variant has a picture.

The price columns also drift on 3 Items (listed below): `refresh_item_stats` is only run when a variant's market stats refresh, so an Item can lag until the next refresh.

## Read-only counts: Items a re-run of the proposed function would change (Production, published Items, 1,057)

| What                                                                                                                | Items |
| ------------------------------------------------------------------------------------------------------------------- | ----- |
| `total_reviews` 0 where the listings carry platform rating counts                                                   | 137   |
| `average_rating` differs from the listings' average                                                                 | 142   |
| price and count columns differ (`min_price`, `max_price`, `price_variant_count`, `listing_count`, `merchant_count`) | 3     |
| no `thumbnail` and no `images` while a published variant has a picture                                              | 80    |

By category (reviews / image / price): cosmetics 31 / 1 / 0, smartphones 26 / 0 / 0, mother-baby 11 / 3 / 0, earbuds 9 / 0 / 0, tablets 8 / 0 / 0, air-purifiers 8 / 0 / 0, smartwatches 8 / 0 / 0, laptops 7 / 0 / 0, refrigerators 6 / 3 / 0, tvs 6 / 6 / 1, monitors 5 / 4 / 2, supplements 5 / 5 / 0, cameras 3 / 1 / 0, washing-machines 2 / 6 / 0, air-conditioners 2 / 7 / 0, hotels 0 / 40 / 0, homestays 0 / 4 / 0.

The same counts, as a query to re-run before and after:

```sql
WITH v AS (
  SELECT i.id, i.total_reviews, i.average_rating, i.thumbnail,
         COALESCE(array_length(i.images, 1), 0) AS n_img,
         (SELECT COALESCE(SUM(p.rating_count), 0) FROM rate.products p
           WHERE p.item_id = i.id AND p.origin = 'crawl') AS d_reviews,
         (SELECT COALESCE(ROUND(AVG(p.rating_star) FILTER (WHERE p.rating_star > 0), 2), 0)
            FROM rate.products p WHERE p.item_id = i.id AND p.origin = 'crawl') AS d_avg,
         (SELECT count(*) FROM rate.master_products mp
           WHERE mp.item_id = i.id AND mp.status = 'published'
             AND (COALESCE(mp.thumbnail, '') <> '' OR COALESCE(array_length(mp.images, 1), 0) > 0)) AS d_img
  FROM rate.items i WHERE i.status = 'published')
SELECT count(*) FILTER (WHERE total_reviews IS DISTINCT FROM d_reviews) AS reviews,
       count(*) FILTER (WHERE average_rating IS DISTINCT FROM d_avg) AS avg_rating,
       count(*) FILTER (WHERE COALESCE(thumbnail, '') = '' AND n_img = 0 AND d_img > 0) AS image
FROM v;
```

## Proposed change (to review; not applied here)

`CREATE OR REPLACE` of `rate.refresh_item_stats(uuid)`: the existing body is kept as it is, and two statements are added after the price UPDATE. The platform counts mirror what `fn_sync_master_product_stats` does for a master, over all the Item's crawl listings (design 4.3, including the unknown-variant ones). The image is filled **only** when the Item has none, from the default variant first, so a seeded or hand-set Item image is never overwritten.

```sql
-- Inside rate.refresh_item_stats(p_item_id uuid), after the existing UPDATE rate.items ... price block:

  -- Platform review count and rating over all crawl listings of the Item (design 4.3).
  UPDATE rate.items i
  SET total_reviews  = r.total_reviews,
      average_rating = r.average_rating
  FROM (
    SELECT COALESCE(pg_catalog.sum(p.rating_count), 0)::integer AS total_reviews,
           COALESCE(pg_catalog.round(pg_catalog.avg(p.rating_star) FILTER (WHERE p.rating_star > 0), 2), 0) AS average_rating
    FROM rate.products p
    WHERE p.item_id = p_item_id AND p.origin = 'crawl'
  ) r
  WHERE i.id = p_item_id
    AND (i.total_reviews, i.average_rating) IS DISTINCT FROM (r.total_reviews, r.average_rating);

  -- An Item with no picture takes its default variant's, else the first published variant that has one.
  UPDATE rate.items i
  SET images = COALESCE(v.images, '{}'),
      thumbnail = COALESCE(NULLIF(v.thumbnail, ''), v.images[1])
  FROM (
    SELECT mp.images, mp.thumbnail
    FROM rate.master_products mp
    WHERE mp.item_id = p_item_id
      AND mp.status = 'published'
      AND (COALESCE(mp.thumbnail, '') <> '' OR COALESCE(pg_catalog.array_length(mp.images, 1), 0) > 0)
    ORDER BY (mp.id = (SELECT d.default_variant_id FROM rate.items d WHERE d.id = p_item_id)) DESC,
             mp.sort_order NULLS LAST, mp.id
    LIMIT 1
  ) v
  WHERE i.id = p_item_id
    AND COALESCE(i.thumbnail, '') = ''
    AND COALESCE(pg_catalog.array_length(i.images, 1), 0) = 0;
```

Grants stay as they are (`refresh_item_stats` is SECURITY DEFINER with `search_path = ''`, executable by `service_role` and `rate_worker`, RS#739), so the worker that calls it needs no new column privilege. `i.images` / `i.thumbnail` are written by the definer, not by the worker.

Order of work for the owner:

1. Review and apply the function change (one `CREATE OR REPLACE`, idempotent).
2. Repair the existing rows with the pattern the design doc already uses (section 7.1): `SELECT rate.refresh_item_stats(id) FROM rate.items WHERE status = 'published';` (1,057 calls; each is a no-op when nothing differs). Expected effect: the 137 / 142 / 3 / 80 counts above fall to 0.
3. Re-run the count query; confirm no `images` of a seeded Item changed (the image UPDATE only touches imageless Items).

Rollback: `CREATE OR REPLACE` the previous body (the function in `20261212183000_rate_m1_m2_items.sql`). The columns are not dropped and no data is lost: the values this adds are derivable again, and an Item image filled this way can be cleared with `UPDATE rate.items SET images = '{}', thumbnail = NULL WHERE <ids from the repair>` if ever needed.

## What this does not change

- `authentic_review_count` and `user_rating_weighted` (the Rate-verified rating) stay as `refresh_item_rating` computes them; the web already prefers `authentic_review_count` and falls back to `total_reviews`.
- No master, listing or review row is written.
- Place and organization Items have no listings, so their `total_reviews` stays 0 (hotels have a variant image in 40 cases: those are filled).

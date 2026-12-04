# Proposal: offer freshness in the stored market stats (`DOS/Rate#2531`)

- **Date:** 2026-12-03
- **Project:** `gulptwduchsjcsbndmua` (shared Production Supabase), read-only
- **Status:** proposal for DOS-Me. Nothing is applied. Zero DDL on the shared prod Supabase from `DOS/Rate` (`AGENTS.md` 0.1).
- **Files:** `2026-12-03-offer-freshness.sql` (migration), `2026-12-03-offer-freshness-rollback.sql`, `2026-12-03-offer-freshness-verify.sql` (fixture and replay test)

## Problem

`rate.refresh_master_market_stats` counts every `in_stock` crawl listing with `price_current > 0`, however long ago the crawler last saw it. A listing the crawler stopped visiting keeps its last price in `master_products.min_price`, `max_price` and `merchant_count` for ever.

## What the PR already does (web, `DOS/Rate#2531`)

The policy lives in `packages/shared-data/src/rules/offer-freshness.ts`: an `in_stock` offer whose `rate.products.last_crawled_at` is older than **14 days** is stale (per-platform override map, empty today; `tiki` is the one to watch). On rate.vn a stale offer stays on the offer table with its observation date and the label "price may be out of date", and it is left out of the current minimum price, the merchant count and "best price now". The web does this itself (`freshMarketStats`) when the page has at least one stale in-stock offer, so the stored stats can lag without a visible effect. This proposal makes the stored stats agree, which matters for everything that reads them without the offer list: the leaderboard, search cards, the API list endpoint and `refresh_item_stats`.

## Production on 2026-12-03 (read-only)

In-stock listings last crawled more than N days ago:

| Platform     | In stock | > 3 days | > 7 days | > 14 days |
| :----------- | -------: | -------: | -------: | --------: |
| `tiki`       |      136 |       19 |        0 |         0 |
| `pharmacity` |       11 |        5 |        0 |         0 |
| `kidsplaza`  |       12 |        2 |        0 |         0 |
| `avakids`    |        9 |        1 |        0 |         0 |
| 36 others    |    1,159 |        0 |        0 |         0 |

One `vnpt` listing was never crawled. **No in-stock listing is older than 7 days today, so the 14 day rule changes no stat today.** The change is a guard for the day a crawler stops. The importer script `pnpm --filter @repo/crawlers report:freshness` prints this table (it needs the anon key in the environment).

## Change

1. **`refresh_master_market_stats`**: add `AND (p.last_crawled_at IS NULL OR p.last_crawled_at > now() - interval '14 days')` to the `priced` CTE. The rest of the body is the prod body as read today, including the 0.4 median bait rule shared with `plausibleMinPrice`. A listing with no `last_crawled_at` still counts, as on the web (unknown age is not stale).
2. **`refresh_stale_offer_market_stats()`** (new, `SECURITY DEFINER`, `search_path = ''`, `EXECUTE` revoked from `PUBLIC`, `anon`, `authenticated`): recomputes every master that has an in-stock listing past the limit. It is needed because the stats are written only when a listing row changes (`trg_products_sync_master_stats`); a listing that is no longer crawled never changes. It returns the number of masters it touched and does nothing when there is none.

## Decisions that stay with DOS-Me

- **Scheduling the sweep** (daily `pg_cron`, or an importer job that calls the RPC with the service key). Without it the stored stats go stale again between writes; the web's own recompute covers the product page meanwhile.
- **Per-platform thresholds.** SQL uses the single constant 14. If `OFFER_STALE_AFTER_DAYS_BY_PLATFORM` gets an entry, the predicate must read the same value, for example from a small `rate.platform_freshness` table.
- **`refresh_item_stats.merchant_count`** counts distinct merchants over every `origin = 'crawl'` listing, sold out or not, so it is an inventory number and already differs from the master's. It is left as it is here; say if it should follow the same rule.

## Rollback and replay test

`2026-12-03-offer-freshness-rollback.sql` puts back the prod body of `refresh_master_market_stats` read on 2026-12-03 and drops the sweep. `2026-12-03-offer-freshness-verify.sql` builds a five-listing fixture inside a transaction it rolls back, and its header lists the row to expect before the migration (`2600000 / 3300000 / 5`), after it (`3000000 / 3300000 / 4`, sweep returns 1) and after the rollback (back to the first row). That run is how the replay stack proves both directions.

The fixture uses the `NOT NULL` columns read from prod today. It has **not been executed**: DOS/Rate does not run DDL or writes on the shared prod Supabase, and no replay database was available to this session.

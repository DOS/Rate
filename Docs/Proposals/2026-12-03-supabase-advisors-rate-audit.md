# Audit: Supabase security and performance advisors, `rate` schema (`DOS/Rate#2514`)

- **Date:** 2026-12-03 (advisors read at 15:19 UTC)
- **Project:** `gulptwduchsjcsbndmua` (shared Production Supabase)
- **Method:** read-only. `get_advisors` (security, performance), then `SELECT` queries on `pg_proc`, `pg_policies`, `pg_class`, `pg_stat_user_indexes`, plus a read of the Rate code that calls each object. No DDL, no writes.
- **Status:** findings and a proposal for JOY. Nothing is applied. Zero DDL on the shared prod Supabase from `DOS/Rate` (`AGENTS.md` 0.1).

## Result

The project reports 12 lint kinds. Nine of them touch `rate`, with **103 findings** (the project total is dominated by other schemas: 2199 unused indexes, 255 unindexed foreign keys, 240 tables without policies). Of the 103:

| Group                             | Findings | What happens                                                                                                                                         |
| :-------------------------------- | -------: | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Migration proposal for DOS-Me** |       14 | 10 permissive policies, 2 trigger-function grants, 1 mutable `search_path`, 1 duplicate index. SQL, rollback, verify and a CI replay are in this PR. |
| **Fix in `DOS/Rate` code**        |        0 | No finding is fixed from code. The code is already correct for each (callers checked below).                                                         |
| **Accept, with a reason**         |       89 | Public API by design, deny-all by design, or too small to matter. Two items carry a follow-up question (section 4).                                  |

No finding is a live exposure: every anon-callable write function is guarded inside the function (ingest key, host allowlist, rate limit, `auth.uid()`, or an unguessable id).

## 1. Findings table (rate schema only)

| #   | Lint                                                             | Level | Object(s)                                                                                        | Rate code depends on it?                                                                          | Group                   |
| :-- | :--------------------------------------------------------------- | :---- | :----------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ | :---------------------- |
| 1   | `security_definer_view`                                          | ERROR | `rate.v_products_with_merchant_trust`                                                            | **Yes.** `rate-api.ts` reads it 3 times through the anon client (1375 rows).                      | Accept (4.1)            |
| 2   | `anon_security_definer_function_executable`                      | WARN  | 17 read and write RPCs the web calls as `anon`                                                   | Yes, each has a caller (4.2).                                                                     | Accept                  |
| 3   | `anon_security_definer_function_executable`                      | WARN  | `review_votes_after_change` (trigger function, executable by PUBLIC)                             | No. A trigger needs no EXECUTE at fire time.                                                      | **Migration B**         |
| 4   | `anon_` and `authenticated_security_definer_function_executable` | WARN  | `search_catalog_autocomplete`, `search_catalog_autocomplete_v2` (4 findings)                     | **No caller in Rate code** (only generated types).                                                | Accept, follow-up (4.3) |
| 5   | `authenticated_security_definer_function_executable`             | WARN  | 25 RPCs: reviews, price alerts, facets, extension                                                | Yes (4.2); every one that writes is guarded by `auth.uid()`, the ingest key or an unguessable id. | Accept                  |
| 6   | `authenticated_security_definer_function_executable`             | WARN  | `review_votes_after_change`                                                                      | No                                                                                                | **Migration B**         |
| 7   | `function_search_path_mutable`                                   | WARN  | `rate.fn_sync_master_product_stats`                                                              | Trigger on `rate.products`; exists only in prod (not in `supabase/migrations/`).                  | **Migration B**         |
| 8   | `rls_enabled_no_policy`                                          | INFO  | `crawl_jobs`, `crawl_runs`, `review_authors`                                                     | No role holds a grant. Reached only through `SECURITY DEFINER` RPCs and the service role.         | Accept (4.4)            |
| 9   | `multiple_permissive_policies`                                   | WARN  | 10 tables, role `rate_worker`, action `SELECT`                                                   | The worker reads through its own policy.                                                          | **Migration A**         |
| 10  | `duplicate_index`                                                | WARN  | `idx_master_products_specs`, `idx_master_products_specs_gin` (identical GIN on `specifications`) | No. Both come from reference migrations.                                                          | **Migration C**         |
| 11  | `unindexed_foreign_keys`                                         | INFO  | `rate.items.category_id` (`items_category_id_fkey`)                                              | Rarely used (only `ON DELETE SET NULL` of a category).                                            | Accept (4.5)            |
| 12  | `unused_index`                                                   | INFO  | 38 indexes (about 10 MB, 9.8 MB in 8 of them)                                                    | Search and facet queries.                                                                         | Accept (4.6)            |

Not present for `rate`: `extension_in_public`, `auth_rls_initplan`, `no_primary_key`.

## 2. Migration proposal (DOS-Me)

Files, all in this folder:

| File                                                                                                     | What                                                                                  |
| :------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------ |
| [`2026-12-03-dos-me-advisor-hardening.sql`](./2026-12-03-dos-me-advisor-hardening.sql)                   | A, B and C in one transaction. Idempotent; each step skips an object that is missing. |
| [`2026-12-03-dos-me-advisor-hardening-rollback.sql`](./2026-12-03-dos-me-advisor-hardening-rollback.sql) | Full rollback, re-runnable.                                                           |
| [`2026-12-03-dos-me-advisor-hardening-verify.sql`](./2026-12-03-dos-me-advisor-hardening-verify.sql)     | Read-only checks V1 to V6; `0` after the migration.                                   |
| [`scripts/test-advisor-hardening-proposal.mjs`](../../scripts/test-advisor-hardening-proposal.mjs)       | CI replay on the throwaway PostgreSQL 17 stack (wired into `ci.yml`).                 |

### A. Ten read policies leave the role PUBLIC (finding 9)

`ALTER POLICY "Public can view ..." ON rate.<table> TO anon, authenticated;` for `categories`, `items`, `master_products`, `merchants`, `price_history`, `product_points`, `products`, `review_analysis`, `review_flags`, `reviews`.

- **Why it is safe.** On all ten tables `rate_worker` has its own policy that covers SELECT (`ALL`, or a `SELECT` policy with `USING (true)`). anon and authenticated keep the same `USING` expressions, so they read the same rows. `service_role` bypasses RLS. `rate_worker` is a member of no other role.
- **Risk:** low. One brief catalog lock per table; no data touched.
- **Rollback:** `ALTER POLICY ... TO public`.

### B. Trigger functions are not an API (findings 3, 6, 7)

- `REVOKE EXECUTE ON FUNCTION rate.review_votes_after_change() FROM PUBLIC, anon, authenticated;`
- `ALTER FUNCTION rate.fn_sync_master_product_stats() SET search_path = '';` plus the same `REVOKE`. The body is fully schema-qualified (`rate.products`, `rate.master_products`), so the empty path changes nothing.
- **Why it is safe.** Postgres checks EXECUTE on a trigger function only at `CREATE TRIGGER`, not when the trigger fires; the replay test proves this with a probe trigger. A function that returns `trigger` cannot be called through `/rest/v1/rpc`, so the revoke removes a warning, not a capability.
- **Risk:** low. The two triggers (`trg_review_votes_after_change`, `trg_products_sync_master_stats`) keep firing.
- **Rollback:** `GRANT EXECUTE ... TO PUBLIC` and `RESET search_path`.

### C. Drop the duplicate index (finding 10)

`DROP INDEX rate.idx_master_products_specs_gin;` (identical to `idx_master_products_specs`, 712 kB, 0 scans, 1884 rows). The step runs only when its twin exists.

- **Risk:** none for reads (the twin serves the same queries). A plain `DROP INDEX` takes a short lock on a 1884-row table.
- **Rollback:** recreate it (`USING gin (specifications jsonb_path_ops)`).
- **Follow-up in the reference copy:** after the apply, mirror the file into `supabase/migrations/` so the replay stops recreating the second index (the later migration `20261018120104` creates it with `IF NOT EXISTS`).

### Order and replay plan

1. Preview: apply, run the verify file (V1 to V6 return 0), run the web smoke (`/`, a category page, a product page, `/api/v1/rate/...` read routes) and the importer `rate_worker` smoke (one crawl ingest, one review analyzer pass).
2. Beta: same, then watch the advisors: findings 3, 6, 7, 9, 10 disappear, nothing else changes.
3. Prod: apply, verify, re-read the advisors.
4. Rollback drill: run the rollback on preview once, then the proposal again. The CI replay already does apply twice, rollback twice, apply again.
5. Mirror the applied file into `supabase/migrations/` and re-run `scripts/check-migration-drift.mjs`.

CI replay result on this branch: passed (apply x2, verify 0, anon/authenticated/`rate_worker` reads unchanged, anon write refused, probe trigger fires without EXECUTE, rollback x2 restores V1 and V4, re-apply).

## 3. What the code does (why group B has no code fix)

Every Rate read and write goes through `getRateClient()`: the anon key, no session (`apps/web/src/lib/rate-api.ts:165`). So the web always runs as `anon`, and revoking anon EXECUTE on a public RPC would break the site.

- Facet and directory RPCs (`get_bank_*`, `get_chain_*`, `get_place_*`, `get_hosting_provider_*`, `get_telecom_provider_*`, `get_category_relation_facets`, `get_item_relations`): called from `apps/web/src/lib/*` and the MCP and OpenAPI servers. All are `STABLE`, read-only, with a fixed `search_path`.
- Extension RPCs: `register_extension_submitter` and `submit_extension_observation` check the ingest key (a SHA-256 compare against `rate.extension_ingest_secret`), a per-network and global rate limit, and a strict payload check. `enqueue_crowd_verify_signal` allows only ten marketplace hosts and counts recent crowd jobs.
- `delete_extension_submitter` takes only the submitter uuid (the data subject's erasure, route `DELETE /api/v1/rate/extension/submitter`). The id is a v4 uuid issued to the extension, so it is a bearer capability. Through PostgREST directly it skips the route's rate limiter, but guessing a uuid is not feasible.
- Review and alert RPCs (`submit_community_review[_v2]`, `edit_`, `delete_community_review`, `my_review_ids`, `my_review_values`, `upsert_price_alert`, `current_user_can_vote_reviews`): each calls `auth.uid()` and is granted to `authenticated` only (not to `anon`).
- Crawl queue RPCs (`dequeue_crawl_job`, `ack_`, `fail_`, ...): not executable by `anon` or `authenticated`, as intended.

## 4. Accepted, with the reason

1. **`v_products_with_merchant_trust` is `SECURITY DEFINER` (ERROR).** The definer is the point: `anon` has **no** SELECT on `rate.merchants` (checked: `has_table_privilege('anon', 'rate.merchants', 'SELECT')` is false), and the view is the narrowed public projection. It exposes only merchant name, official flag, location and risk scores (not `entity_hash` or other columns), only for `products.origin = 'crawl'`, read-only. Switching to `security_invoker` would make every anon read of the view fail (1375 rows, three call sites). The alternative is a column-level grant on `rate.merchants` plus `security_invoker`, which exposes those merchant columns (including `entity_hash`, the join key) to `/rest/v1/merchants`. That is a wider exposure than the definer view, so it is **not proposed**. The `authenticated` grant on the view is unused by code but harmless; revoking it can ride along with any later change to the view.
2. **17 anon and 25 authenticated `SECURITY DEFINER` RPCs.** Public API by design, guarded inside as listed in section 3. The advisor cannot see the in-function guards.
3. **`search_catalog_autocomplete` and `_v2`: no Rate caller.** They are only in the generated types. Revoking `anon` EXECUTE is probably right, but `DOS-Me` or Rate Services may call them. **Follow-up question:** confirm there is no other caller, then revoke (one line each, same rollback pattern).
4. **`crawl_jobs`, `crawl_runs`, `review_authors`: RLS on, no policy.** Deny-all for every API role is the intent. No role has a table grant (checked), and the queue is reached through `SECURITY DEFINER` RPCs that only the worker role can execute. Adding a policy would add a path.
5. **`rate.items.category_id` has no covering index.** `idx_items_status_cat_price (status, category_id, min_price)` does not lead with `category_id`, so the FK check on a category delete scans `items` (1569 rows). Categories are deleted almost never. Revisit if `items` passes about 50k rows.
6. **38 unused indexes, about 10 MB.** `pg_stat_database.stats_reset` is null, so the counters run from the cluster start, an unknown window. At 1.9k masters and 1.6k items the planner prefers a sequential scan, so a search or facet index shows 0 scans. Eight indexes hold 9.8 MB (the trigram and specs GIN indexes serve search and facets at scale); the other 30 are 8 kB to 90 kB. Dropping them gains nothing now and costs a rebuild later. **Revisit** when the catalog passes about 50k rows or stats cover 30 days, and drop only an index that still shows 0 scans then.

## 5. Open for JOY

- Approve the migration (A, B, C) for the DOS-Me ledger, or change the scope.
- Decide whether to chase the two autocomplete RPCs (4.3); this needs one check with DOS-Me and Rate Services before a revoke.

## 6. Reproduce

Run `get_advisors` for `security` and `performance` on `gulptwduchsjcsbndmua`, keep `schema = rate`, then the object queries above (`pg_proc.prosecdef`, `has_function_privilege`, `pg_policies`, `pg_stat_user_indexes`). The CI replay: `node scripts/test-advisor-hardening-proposal.mjs` (needs Docker).

# Rate Platform Roadmap - Zero-Strapi & Open-Core Architecture (2026)

> **Last updated:** 2027-01-02  
> **Standardized Tech Stack:** TypeScript 7.0.2 + Next.js 16.4.5 + React 19.3 + Tailwind CSS v4, shadcn/ui & `@repo/design-system` + Zod 4 (`4.6.5`) + Pure PostgreSQL 17 (Supabase Cloud `rate` schema) + Open-Core Two-Repository Split (`DOS/Rate` & `DOS/Rate-Services`)  
> **GitHub Project Board (Multi-Agent Queue):** [https://github.com/orgs/DOS/projects/9](https://github.com/orgs/DOS/projects/9)  
> **Release History (record each release once in CHANGELOG, never here):** See [`Docs/Resources/CHANGELOG.md`](./CHANGELOG.md) and monthly archives under [`Docs/Resources/changelog/`](./changelog/)  
> **Release & Promotion Workflow (`dev` -> `main`):** See [`Docs/Resources/RELEASE.md`](./RELEASE.md)  
> **Review Trust Model Specification (v2):** See [`Docs/Platform/review-trust-model.html`](../Platform/review-trust-model.html)  
> **Size Policy (DOS/Rate#6335):** Keep this file `<= 60 KB` with every line `<= 2,000` characters (enforced in CI by `scripts/ci/classify-docs-only.mjs`). Replace the `main` and `dev` status bullets on each sync; never append wave history here.

---

## 1. Composable 4-Layer Architecture

**Rate Platform (`rate.vn`)** runs on a composable 4-layer architecture with zero dependency on Strapi CMS or Redis:

1. **Layer 1 - Web BFF, Pure Domain, REST API v1 & AI Surfaces (`apps/web` in `DOS/Rate`):**
   - **Next.js 16.4.5** (App Router + Turbopack) + **React 19.3** + **Tailwind CSS v4 / shadcn/ui / `@repo/design-system`** + **`next-intl`** (`vi` default at `/` and `en` only, `localePrefix: 'never'`, safe `/cs/...` `308` redirects per `#4298`).
   - Complete Native Dark Theme (`#392`, dual-theme WCAG a11y across 36 routes / 144 checks), Modern Web UI/UX Waves A-G & Core Web Vitals optimizations (`Cmd+K`, `<ViewTransition>`, `useOptimistic`, native `<dialog>` sheets, `<Suspense>` streaming, `React.cache()`), and enforced **Content-Security-Policy** (`#3796`).
   - Strict separation between pure domain modules (`apps/web/src/lib/rate-domain*.ts`) for Client Components and the `React.cache()` + `server-only` server layer (`apps/web/src/server/rate/`), running the **Item / variant / listing model** unconditionally in Production.
   - **Unified 5-Star UI Rule** (`#2062`, `#2069`, [`design-system/README.md`](./design-system/README.md)): every user-facing rating renders strictly as stars on a 5-star scale. 10-point numbers exist only in storage and public API schemas.
   - Built-in **Ask Rate AI** sidebar (**DOS Claw**, `rate.assistant`), **Shopping Intent Watch** Phases 1-7 (`/watchlist`, `/deals`), **QR/Barcode & Product Origin Verification** Phases 1-3 (`/inspect`, PDPs, DOS Chain Testnet `3939` pinned, Mainnet `7979` pending owner EOA signing), and **Rate standalone Brevo onboarding email + RFC 8058 unsubscribe** (LIVE on Production).
   - **`https://api.rate.vn`:** OpenAPI 3.1.0 at `/v1/openapi.json`, 28+ endpoints with `X-Rate-Data-Freshness`, RFC `RateLimit-*` headers, zero-PII telemetry, and `/developers` early-access portal.
   - **`https://mcp.rate.vn`** (also `/api/mcp` and `/[locale]/mcp`): **Rate Shopping MCP Server** (Streamable HTTP, 21 read-only tools, 9 dynamic resource templates, `completion/complete` autocomplete), **LIVE on the Official MCP Registry** (`io.github.DOS/Rate@1.1.1`), **Glama Verified TDQS `A 4.4/5.0`**, **LIVE on Claude Connectors Directory** (`https://claude.ai/directory/rate-vn`), plus `/.well-known/mcp/server-card.json`, `agent-card.json`, `/llms.txt`, and `/llms-full.txt`.
2. **Layer 2 - Open-Core Intelligence Engine (`apps/importer` & `packages/shared-data` in `DOS/Rate`):**
   - **38 canonical categories (`ALL_CANONICAL_CATEGORY_SLUGS`)** across 4 entity types (`product`, `service`, `place`, `organization`):
     - Core tech (5), TV & home appliances (5), finance & telecom services (2), health/beauty/mother-baby (3), food & hospitality (4), local services & credit cards (5), prosumer hardware & cloud (3), real estate (4), brand chains (1), banking & branches (2), digital infra & telecom providers (2), healthcare & education (2).
   - Immutable per-review **Criteria v7** (electronics, `#2084`) and **Criteria v8** (all non-electronics categories, `#2089`-`#3139`).
   - `ProductNormalizer`, fail-closed 3-tier `EntityMatcher`, provenance-tracked `AiSpecEnricher`, and 6-axis `AiReviewAnalyzer` (Bayesian shrinkage $k=3, \mu_0=4.2$, 3-shingle copy-paste detection, dual merchant risk separation).
3. **Layer 3 - Private Anti-Detect Scraper & Queue Worker (`DOS/Rate-Services`):**
   - **22 Vietnamese marketplaces and retail chains** (`EXTENSION_CAPABILITY_MATRIX`): 10 core platforms (`shopee`, `lazada`, `tiki`, `tiktok`, `cellphones`, `tgdd`, `fptshop`, `hoangha`, `didongviet`, `phongvu`) and 12 retail chains (`dienmayxanh`, `topzone`, `gearvn`, `nguyenkim`, `shopdunk`, `hacom`, `clickbuy`, `viettelstore`, `pico`, `mediamart`, `memoryzone`, `anphatpc`).
   - Runs `MultiPlatformScraper`, `SmartJobSeeder`, `MultiPlatformSearchDiscovery`, `PriceAlertEvaluator`, `PriceAnomalyAuditor`, `MerchantRiskAuditor`, `ReviewBurstAuditor`, and `PriceSpreadAuditor` sharing `@repo/crawlers` via `vendor/rate`.
4. **Layer 4 - Database, Atomic Queue & In-DB Trigger Engine (`Supabase Cloud PostgreSQL 17` - `rate` Schema):**
   - Single authoritative migration ledger in `DOS-Me/supabase/migrations/` (Open-Core mirror in `supabase/migrations/`), following `DOS/DOS.Me#3084` Self-Serve PR Gatekeeper and `DOS/DOS.Me#3083` `-- replay-migration:` pgTAP tests.
   - Live **Item / variant / listing** hierarchy (`rate.items` -> `rate.master_products` -> `rate.products`), plus `item_relations`, `extension_observations`, `price_history`, `reviews`, `review_flags`, `review_votes`, `business_claims`, `product_identifiers`, `product_certifications`, `product_origin_profiles`, and `product_attestations`.
   - Atomic `FOR UPDATE SKIP LOCKED` queue with `claim_token` isolation and least-privilege RPCs.

---

## 2. Completed Phases Summary (Full History in [`CHANGELOG.md`](./CHANGELOG.md))

- [x] **Phase 1 - PostgreSQL 17 Foundation & Two-Tier Schema:** Bootstrapped `rate` schema, `crawl_jobs` queue, 10-group Zod spec schemas, and `match_master_product`.
- [x] **Phase 2 - Scraping Pipeline, Deduplication & Multi-LLM AI Spec Enricher:** Built `ProductNormalizer`, `EntityMatcher`, `AiSpecEnricher`, and deduplicated `price_history` queue workers.
- [x] **Phase 3 - AI Review Intelligence, Dual Risk Score & Weighted Review Voting:** Added 5-category review flag classification, `dosafe_risk_score` / `review_risk_score` separation, and weighted helpfulness voting.
- [x] **Phase 4 - 5-Category Directory, 1v1 Versus, Deal Radar & Next.js 16 (`4.1 -> 4.78`):** Initial 5-category UI, `/leaderboard`, `/compare`, `/deals`, `/inspect`, `/merchants`, `/watchlist`, `/developers`.
- [x] **Phase 5 - 10 Initial Marketplaces, Chrome MV3 Extension & Auditors (`5.1 -> 5.20`):** First 10 platforms, Shadow DOM + Side Panel MV3 extension, `@repo/crawlers` unification, and Strapi retirement.

Detailed history for Phases 1 to 7 is archived in [`changelog/2026-10-to-11-phases-1-to-7.md`](./changelog/2026-10-to-11-phases-1-to-7.md).

---

## 3. Active & Upcoming Roadmap (Phase 6 & Phase 7)

### Phase 6: Security Hardening, Database Performance & Review Trust Model v2

- [x] **6.1. Review Trust Model v2 (P1-P4) & 6-Axis Trust UI (`#162`, `#166`, `#169`, `#184`):** 6-axis scoring, Bayesian shrinkage, Wilson lower bound, anomaly warnings, sponsorship badges.
- [x] **6.2. Least-Privilege Lockdown, `server-only`, 16/16 CSV Guards & Backfill Split (`#159`-`#188`):** Zero service-role key on public web paths, `server-only` boundaries, `escapeCsvCell` on all 16 CSV exports, dry-run-by-default backfills.
- [x] **6.3. Hardened SQL Procedures, BRIN/GIN Indexes & DB Filtering (`#176`-`#188`):** Locked `search_path = ''`, `SECURITY INVOKER` views/RPCs, BRIN index on `price_history`, flood guards on `review_votes`, DB-pushed catalog search/facets.
- [ ] **6.4. Migration Ledger Sync to `DOS-Me` & Replay Testing (Audit C9 / K1 - `#193`, `#226`, `#302`, `DOS/DOS.Me#1239`):**
  - [x] Hermetic PG17 replay (`pnpm test:migrations`) and drift check (`pnpm check:migrations`), plus codified `DOS/DOS.Me#3084` / `#3083` workflow (`#4521`).
  - [x] Key `rate` migrations LIVE on Production Supabase `gulptwduchsjcsbndmua`: criteria/reviews/item model/38 categories, `product_identifiers` + `product_certifications` (`DOS/DOS.Me#2995`), `product_attestations` + outbox (`DOS/DOS.Me#3008` / `PR #3031`), `product_origin_profiles` (`DOS/DOS.Me#3059`), onboarding email tables + `rate-email-unsubscribe` Edge Function (`DOS/DOS.Me#3065`), `set_email_preferences` RPC (`DOS/DOS.Me#3099`), and `commit_community_review_verdict` (`DOS/DOS.Me#3242` via `DOS/DOS.Me#3327`).
  - [ ] Pending `DOS-Me` / owner approval:
    - [#613](https://github.com/DOS/Rate/issues/613) (vote eligibility RLS), [#594](https://github.com/DOS/Rate/issues/594) (iPhone 16e offer move), [#887](https://github.com/DOS/Rate/issues/887) (product image bucket), [#802](https://github.com/DOS/Rate/issues/802) (exclude bait prices from `min_price`)
    - [#1120](https://github.com/DOS/Rate/issues/1120) (trust view duplicate offer guard), [#1172](https://github.com/DOS/Rate/issues/1172) (trigger stats refresh on listing relink), [#1247](https://github.com/DOS/Rate/issues/1247) (global per-network rate limit for extension ingest)
    - [#1965](https://github.com/DOS/Rate/issues/1965) (composite index on `rate.reviews` for keyset pagination), [#1543](https://github.com/DOS/Rate/issues/1543) (post-promotion verification), [#1150](https://github.com/DOS/Rate/issues/1150) / [#1160](https://github.com/DOS/Rate/issues/1160) (M3/M4 constraints)
    - [DOS/DOS.Me#3008](https://github.com/DOS/DOS.Me/issues/3008) remaining Mainnet `7979` owner EOA signing (`0x310bc061...`) for `SchemaRegistry.register` + `DOSAttester.allowSchema` (deterministic `schemaUid`: `0x0ee56ee90202fbb66e55eb652516c9572c4cf3c08117a2df83477b3358791111`; kept `null` in Rate until confirmed on-chain).
- [ ] **6.5. Branch Protection & GitHub Secret Protection (Audit K3 - `#191`):**
  - [x] Dependabot, CodeQL on `push` + weekly schedule (`#4179`), per-PR `gitleaks` (`#305`), Branch Rulesets (`#1073`), Vercel Production Guard & CI prebuilt offload (`#2087`, `#4141`).
  - [ ] GitHub Secret Scanning + Push Protection ([#191](https://github.com/DOS/Rate/issues/191)): API returns `422` ("blocked by an enterprise policy"); awaiting enterprise policy enablement.
- [x] **6.6. Authenticated User Write Paths & Cookie Sessions (`#155`, `#194`):** `@supabase/ssr` cookies, `proxy.ts` routing & same-origin checks, user-credential RPC execution.
- [x] **6.7. 2026 Tooling Baseline (`#192`-`#263`):** SHA-pinned Actions, Zod 4, ESLint 9 `--max-warnings 0`, esbuild extension bundling, React Compiler, PII-redacting structured logs.
- [x] **6.8. Standardized Bilingual Localization (`vi` + `en`) (`#241`-`#279`, `#4298`):** `vi` default + `en`, legacy `cs` removed with safe `/cs/...` `308` redirects across 38 categories & 22 platforms.
- [x] **6.9. Open-Core Engine & Rate-Services Hardening (`#215`, `#259`, `#261`):** `strict: true`, `no-explicit-any: error`, `DomainTokenBucketLimiter`, `PlatformCircuitBreaker`, `algorithmMeta` provenance.
- [x] **6.10. Enforced Multi-Agent Task Claim Protocol (`#325`-`#429`, `#1673`-`#1678`, `#2385`):** `labels.yml`, `task-claim` check, atomic `refs/claims/<n>` locks & tombstone release via `board.mjs`.
- [x] **6.11 & 6.12. Input Schema Bounds & Fetch Hardening (`#522`-`#1056`, `#2614`-`#2704`):** Prototype-pollution / lone-surrogate / sparse-array guards, ReDoS fixes, `redirect: 'error'`, `cancelUnreadResponseBody`, `Cache-Control: no-store` on API errors.
- [ ] **6.13. Security Headers, Enforced CSP & API Hardening (`#957`, `#1312`-`#1324`, `#1961`-`#1964`, `#3796`, `#4098`-`#4128`):**
  - [x] `SUPABASE_SECRET_KEY`, fixed public error envelopes, rate limits, top-level route `try/catch` guards, enforced CSP with zero-violation E2E (`e2e/csp-enforce.spec.ts`), deferred GA4 loader.
  - [ ] Open follow-ups: umbrella CSP tracking closure ([#1311](https://github.com/DOS/Rate/issues/1311)) and DB-level rate limiting on review vote cache invalidation ([#1306](https://github.com/DOS/Rate/issues/1306)).
- [x] **6.14. Production Grants Verification ([#1173](https://github.com/DOS/Rate/issues/1173)):** Verified Production privileges and RLS policies on `review_votes` and refresh RPCs.

### Phase 7: Provenance-Verified Catalog Scale, Live Item Model, 38 Categories, AI Shopping & Operations

- [ ] **7.1. Provenance-Verified Catalog Expansion:**
  - [x] 100% sourced electronics seeds (`seed_not_sourced` electronics = `0`), Wave 1-8 sourced seeds, required spec definitions (`#3687`), and official logo domain guards (`#3554`, `#4481`).
  - [ ] Open data items: [#1756](https://github.com/DOS/Rate/issues/1756) (iPhone 17e draft image & publish), [#2981](https://github.com/DOS/Rate/issues/2981) (apply 14 Wave 6/6b seeds in Prod), [#2868](https://github.com/DOS/Rate/issues/2868) & [#3159](https://github.com/DOS/Rate/issues/3159) (dead/missing images), [#3674](https://github.com/DOS/Rate/issues/3674) (published masters with no offer), [#2870](https://github.com/DOS/Rate/issues/2870) & [#3675](https://github.com/DOS/Rate/issues/3675) (missing required key specs).
- [x] **7.2. Behavioral Route Handler Test Suite (`#179`, `#187`, `#3922`):** Direct `NextRequest -> NextResponse` tests across all REST API v1 endpoints.
- [x] **7.3. Multi-Tier Next.js 16 Data Caching (`withRateDataCache` & `/api/v1/rate/revalidate` - `#186`, `#4504`-`#4520`):** Layered `React.cache()` + tag-based `unstable_cache`, `BUSINESSES` Data Cache, IndexNow `after()` dispatch (`INDEXNOW_KEY` live on `rate.vn`), and partial-outage non-cacheable guards.
- [x] **7.4. Hermetic Playwright E2E Stack & 3-Way Sharding (`#312`, `#317`, `#2011`, `#4181`, `#4253`):** Local PG17 + PostgREST E2E stack, 3-way parallel CI sharding, flake hardening.
- [x] **7.5. Migration-Generated `rate` Database Types (`#313`-`#331`):** `pnpm gen:db-types` / `pnpm check:db-types`.
- [x] **7.6 & 7.7. Exact HTTP Statuses, Uncached Errors & E2E Hygiene (`#316`-`#419`, `#2654`):** Eliminated soft 404s, chunked `in()` queries, Docker container cleanup.
- [x] **7.8. CI-Gated WCAG 2.1 AA Accessibility (`#362`-`#4491`):** 144 dual-theme `axe` checks across 36 routes, 32 theme screenshots, shared contrast helper (`e2e/light-mobile-craft.spec.ts`).
- [ ] **7.9. Honest Catalog Data, Unified `@graph` Structured Data & Modern SEO 2026 (`#733`-`#4520`):**
  - [x] Link integrity, canonical `/vi`-free URLs, Deal Radar median-band outlier guard, Schema.org `@graph` across all key routes, GSC Other-4xx crawl hygiene, `Content-Signal`, Markdown 404 negotiation, and live Production IndexNow.
  - [ ] Open follow-ups: [#1625](https://github.com/DOS/Rate/issues/1625) (upstream Next.js page-level `notFound()` shell) and [#887](https://github.com/DOS/Rate/issues/887) (TGDD thumbnails awaiting `DOS-Me` image bucket).
- [x] **7.10. Item / Variant / Listing Model (ACTIVE IN PRODUCTION - `#1984`, `DOS/DOS.Me PR #2045`):**
  - [ ] Open `DOS-Me` follow-up: M3/M4 constraints ([#1150](https://github.com/DOS/Rate/issues/1150), [#1160](https://github.com/DOS/Rate/issues/1160)).
- [ ] **7.11. One Rating, Criteria v7/v8, 5-Star UI Rule & Review Quality ([#1531](https://github.com/DOS/Rate/issues/1531)):**
  - [x] Single stored `rating_score`, Criteria v7/v8, 5-Star UI Rule, review photos + keyset pagination, author edit/delete, merchant replies, social review signals, Smartphone First-Reviewer funnel QA.
  - [ ] Open items: [#1623](https://github.com/DOS/Rate/issues/1623) (persisting `product_points` AI verdicts pending `DOS-Me`) and final umbrella closure confirmation on [#1531](https://github.com/DOS/Rate/issues/1531) / [#1544](https://github.com/DOS/Rate/issues/1544).
- [ ] **7.12. Chrome MV3 Browser Extension Across 22 Vietnamese Platforms ([#1606](https://github.com/DOS/Rate/issues/1606)):**
  - [x] 22 platforms, 38 categories, 5-star Buyer/Expert SVG badges, social review link & bait-price reporting.
  - [ ] Open items: [#1606](https://github.com/DOS/Rate/issues/1606) (Production observation check & Chrome Web Store release) and [#1247](https://github.com/DOS/Rate/issues/1247) (global per-network rate limit).
- [x] **7.13. Performance, Tailwind CSS v4, Modern Web Craft Waves A-G & Dark Theme `#392`:** Lighthouse 95-99 Mobile / 99-100 Desktop / 100 A11y-BP-SEO; full detail in [`changelog/`](./changelog/).
- [ ] **7.14. Normalizer Re-key & Variant Separation ([`Docs/Proposals/2026-10-30-rekey-decisions.md`](../Proposals/2026-10-30-rekey-decisions.md)):**
  - [x] Dry-run mode, pre-write snapshot + `--revert`, `--only`, RAM-aware laptop keys, watch size/LTE keys.
  - [ ] Open Production data re-keys: [#1407](https://github.com/DOS/Rate/issues/1407) (watch spellings), [#1491](https://github.com/DOS/Rate/issues/1491) (legacy iPad Wi-Fi vs 5G & MacBook RAM rows), [#1540](https://github.com/DOS/Rate/issues/1540) (pre-`#1506`/`#1508` masters).
- [x] **7.15. 38 Canonical Categories, Business Directory & Community Surfaces (`#1904`-`#4163`):** Full 38-category directory, `/businesses`, place claims, photo moderation, `/rewards`, `/requests`, `/reviewers/[slug]`, verified coupons on `/deals`.
- [x] **7.16. `api.rate.vn`, `mcp.rate.vn` (21 Tools), Official MCP Registry, Glama TDQS `A 4.4/5.0`, Claude Connectors Directory & AI Benchmark Suite:** See [`CHANGELOG.md`](./CHANGELOG.md) and [`changelog/2026-12-waves-58b-to-122.md`](./changelog/2026-12-waves-58b-to-122.md) for Waves 66-212 rollout details.
- [ ] **7.17. Locale-Aware Formatting & Operational Observability (`#2377`-`#2647`, `#4298`):**
  - [x] Standardized `vi` + `en` formatting across Web, Extension, and OG Truth Cards.
  - [ ] Open ops item: [#2421](https://github.com/DOS/Rate/issues/2421) (Production runtime error sweep blocked on Vercel runtime log read access, `403`).
- [ ] **7.18. Importer Data Accuracy: Keys, Places, Offer Freshness, Official Logos & Item Roll-ups (`#2530`-`#4564`):**
  - [x] Post-publish `refresh_item_stats`, model-conflict guards, 14-day stale-offer exclusion, 100% sourced electronics seeds, official logo entity-domain guards (`#3554`, `#4481`), Google Places pacing + backoff (`#4531`), and `--expect-creates` / `--plan-hash` guards (`#4564`).
  - [ ] Open data hygiene items:
    - Watch / ceramic-case / brand normalizer splits: [#2535](https://github.com/DOS/Rate/issues/2535), [#3081](https://github.com/DOS/Rate/issues/3081), [#3087](https://github.com/DOS/Rate/issues/3087), [#3098](https://github.com/DOS/Rate/issues/3098), [#3100](https://github.com/DOS/Rate/issues/3100), [#3102](https://github.com/DOS/Rate/issues/3102), [#3490](https://github.com/DOS/Rate/issues/3490).
    - `DOS/Rate-Services` apply runbooks queued on `DOS/Rate-Services#1882` (`vendor/rate` bump): [#3493](https://github.com/DOS/Rate/issues/3493), [#3514](https://github.com/DOS/Rate/issues/3514), [#3688](https://github.com/DOS/Rate/issues/3688), [#3554](https://github.com/DOS/Rate/issues/3554), `#4531`, `#4564` (unblocking `DOS/Rate-Services#1640` and `#1571`).
    - Google Place IDs ([#3575](https://github.com/DOS/Rate/issues/3575)): `2,363` places missing `google_place_id` (free `5,000`/month tier, `$0`), awaiting owner approval for apply.
    - Legacy `vn`-province / foreign-script place cleanup: [#2973](https://github.com/DOS/Rate/issues/2973), [#3644](https://github.com/DOS/Rate/issues/3644).
- [x] **7.19. Ask Rate AI (DOS Claw) & Shopping Intent Watch Phases 1-7 (`#4089`-`#4322`):** Durable quotas, guest sub-caps, citation freshness, Save-as-Watch, Pause/Resume, inline edit, Matched Deals drawer, and staleness refresh cap.
- [x] **7.20. Automated Benchmark Transparency, Item-View Telemetry & First-Reviewer Funnel (`#4170`-`#4176`):** Automated vs editorial score separation, `ItemViewBeacon` counters, Smartphone First-Reviewer funnel verified.
- [x] **7.21. Sub-10-Minute PR CI & Prebuilt Deploy Pipeline (`#4141`, `#4179`-`#4190`, `#4451`, `#4456`, `#4584`):** CodeQL off PR path, docs-only fast-path, batched PG17 replay, 3-way Playwright sharding (`~5m` warm), Docker pull retry hardening, and 100% CI prebuilt Vercel offload (`0` Vercel build minutes).
- [ ] **7.22. QR, Barcode & Product Origin Verification Phases 1-3 (`#4317`-`#4525`, `DOS/DOS.Me#2995`, `#3008`, `#3059`):**
  - [x] Phase 1 (client GS1/IMEI/QR/camera), Phase 1.5 (image decode, GS1 Digital Link, local history), Phase 2 (`origin-lookup`, DB tables LIVE on Prod), Phase 2.5 (Batch 1 backfill LIVE + Option A2 `product_origin_profiles` LIVE & populated on Prod), and Phase 3 Testnet `3939` (`schemaUid` pinned, Prod DB tables LIVE).
  - [ ] **Cross-Repo Follow-up - Phase 3 Mainnet `7979` Schema Registration:** Awaiting owner EOA signing (`0x310bc061...`) on [DOS/DOS.Me#3008](https://github.com/DOS/DOS.Me/issues/3008) (`registered: false`; deterministic `schemaUid`: `0x0ee56ee90202fbb66e55eb652516c9572c4cf3c08117a2df83477b3358791111`; keep `registeredSchemaUid = null` in Rate until confirmed on-chain).
- [x] **7.23. Rate Standalone Brevo Onboarding Email & Notification Preferences (`#4417`-`#4546`, `DOS/DOS.Me#3065`, `#3099`):** Authenticated `rate.vn` Brevo domain (`Rate.vn <hi@rate.vn>`), RFC 8058 unsubscribe Edge Function, `/[locale]/email/preferences`, and `set_email_preferences` RPC LIVE on Production.

---

## 4. Status On 2027-01-02

- **`main` branch:** `66e45d51e5b0cccac3300ac039e7e491a91b0634` (Wave 287, Release #211 via `PR #7255`, `2027-01-02`, LIVE on `rate.vn`).
- **`dev` branch:** Synced with `main` `66e45d51e5b0cccac3300ac039e7e491a91b0634` (`54e2ee6d` head at promotion); Wave 288 PRs queued on `dev`.

### 4.1. Release History & Archives (Single Source of Truth)

Release notes are recorded **once** in [`CHANGELOG.md`](./CHANGELOG.md) (never duplicated here):

- **Waves 264 to 287 Highlights (`PR #7079` to `PR #7255`, Releases #188-#211):**
  - Closed `#7037` across Releases #188-#192: converted `/deals` and `/compare` to ISR (`revalidate = 600`) with Wave 81 outage guards, trimmed `/leaderboard` RSC payloads, added cancellable `warm-prod-hubs.yml` post-deploy warming (`vi`/`en`), disallowed combinatorial filter crawl traps in `robots.ts`, and hardened PDV lazy panels.
  - Fixed bare `/compare` defaulting to `smartphones` while preserving post-URL-mount user inputs (`#7101`), decluttered `/deals`, `/leaderboard`, `/merchants`, and `/watchlist` headers, and added AI Assistant Playwright E2E coverage with WCAG 2.2 AA fixes (`#7113`, `#5655`).
  - Shipped `ai-digest?format=shorts` (`#7121`) with OpenAPI/`llms.txt`/API Playground preset parity (`#7127`, `#7135`), `--rate-brand-hover` button contrast hardening (`#7128`), `main`-only CWS publish binding (`#7109`), Dependabot override bumps (`#7110`), `/reviewers/[slug]` claim badge overflow fix (`#7134`), and importer ReDoS/KMP test hardening (`#7129`, `#7136`).
  - Waves 272-281 (Releases #196-#205): unlayered heading styles across `ReviewerProfile.module.css`, `merchant-profile.module.css`, `SpecsSection.module.css`, and `LeaderboardExplorer.module.css` (`#7141`, `#7158`, `#7165`), decluttered `/inspect`, `/businesses`, and `/developers` hero eyebrows (`#7142`), aligned `business-claim.ts` with Production `rate.business_subscriptions` columns plus multi-claim tier selection, shared `merchants.item_id` lookup, and `revalidateTag` invalidation (`#7148`, `#7164`), shipped filter-aware Ask Rate AI quick prompts including deepened `home`/`compare` flows, item-aware `watchlist?items=...` and `merchant`/`business` directory prompts, `trayCategory`/`empty` parity, `MAX_WATCHLIST_FILTER_ITEMS = 5` alignment with `sector`/`type` sentinel guards, and `<= 120`-char comma-boundary caps on client and server `sanitizePageContext` for `brands`/`ids`/`slugs`/`items` (`#7149`, `#7157`, `#7185`, `#7192`, `#7199`, `#7208`), Shopping Intent Watch delta/freshness helpers wired into `ShoppingIntentPanel.tsx` with `visibilitychange`/`focus` refresh, stacked card header and grouped actions, and hidden mobile chip, drawer sort-bar, watchlist, `/smartphones`, `/merchants`, and final 10 site-wide `[scrollbar-width:thin]` horizontal scrollbars plus `no-thin-scrollbar-guard.test.ts` (`#7150`, `#7171`, `#7178`, `#7186`, `#7193`, `#7200`, `#7206`, `#7207`), and deterministic `daily-shorts.mjs` CLI with URL canonicalization, `expectedLocale` check, VI diacritics, `--min-scripts`, and pre-fetch `--min-scripts > --limit` fail-fast (`#7151`, `#7157`, `#7173`, `#7179`).
  - Wave 282 (Release #206): hid all 5 horizontal CSS module `scrollbar-width: thin` rules (`@supports not (scrollbar-width: none)` WebKit fallbacks) with a block-level CSS parser in `no-thin-scrollbar-guard.test.ts` (`#7215`), added zero-secret `.github/workflows/daily-shorts-digest.yml` (daily `01:00 UTC` + `workflow_dispatch`, SHA-pinned, `vi`+`en` md/json artifacts) (`#7216`), and synced release docs through Release #205 (`#7217`).
  - Wave 283 (Release #207): kept `/compare` `.floatingStickyDock` opaque (`isolation: isolate`, reveal animation moved to `.floatingStickyInner` + reduced-motion override; live `375x812` & `1440x900` verified) (`#7225`), added single-fetch multi-format output (`--out-md` / `--out-json`) in `daily-shorts.mjs` with path/conflict guards and per-locale resilience in `daily-shorts-digest.yml` (`#7226`), and synced release docs through Release #206 (`#7227`).
  - Wave 284 (Release #208): stopped halving `0-5` `expert_criteria_scores` across all 4 readers (`expert-citations.ts`, `leaderboard-engine.ts`, `deals-scoring.ts`, `use-case-weights-core.ts`; live `1440x900` verified) (`#7222`), switched `bank-savings` to a 12-month representative term with labelled rates and interest-rate wording (`vi`/`en`; live `1440x900` verified) (`#7223`), and synced release docs through Release #207 (`#7234`). Ecosystem milestone: `#6881` Bucket 7 (`RATE_VN_SIGN_OFF`, 16/16 locked) unblocked `DOS/DOS.Me` Phase 3B (`260/260`).
  - Wave 285 (Release #209): added Smarty-style price-error and missed-promo metrics plus 50-query `cases.smarty-vn.json` (`pending_live_capture`, zero fabricated prices/scores) (`#7237`), anchored `/compare` `.floatingStickyDock` to live `navRect.bottom` with `Math.floor` and `MutationObserver` (exact `0px` mobile gap, `-0.5px` desktop) (`#7238`), and synced release docs through Release #208 (`b37f8f01`) plus `#6881` milestone (`#7239`).
  - Wave 286 (Release #210): tightened mixed negative-list negation and `doi tra` bridge guards in `llm-adapter.mjs` (identity-only override) (`#7244`), added fresh-rate savings OG term fallback (`pickSavingsItemVariantProduct` in `og/route.ts`, `Cache-Control: no-store` on read failures) plus hidden VND price-tier chips and `nguồn đối chiếu` / `sources tracked` wording on `/leaderboard?cat=bank-savings` (`#7245`), and synced release docs through Release #209 (`5dc8e634`) (`#7246`).
  - Wave 287 (Release #211): added `$0` live Rate MCP probe and independent Schema.org capture runner (`run-smarty-mcp-probe.mjs`, 48/48 benchmark tests, CI wired) plus dark-theme report `Docs/Proposals/2027-01-02-smarty-vn-mcp-probe.html` (76KB; 50/50 probed, 0 RPC errors, `p50=424.58ms`, `p95=878.73ms`, `match_shopping_intent` `0/50`, `search_verified_catalog` fallback `13/50` [`26%`], variant check `10 of 10`, same-retailer parity `3/3` [`100%`, `0.00%` delta on CellphoneS], Schema.org GT `6/50` variant-confirmed) (`#7251`), and synced release docs through Release #210 (`8b883653`) (`#7252`).
- Recent releases (`7.180 -> 7.189`, including Wave 212 AI): [`CHANGELOG.md`](./CHANGELOG.md)
- Waves 193 to 202 (`7.170 -> 7.179`): [`changelog/2026-12-waves-193-to-202.md`](./changelog/2026-12-waves-193-to-202.md)
- Waves 123 to 192 (`7.101 -> 7.169`): [`changelog/2026-12-waves-123-to-192.md`](./changelog/2026-12-waves-123-to-192.md)
- Waves 58B to 122 (`7.1 -> 7.100`): [`changelog/2026-12-waves-58b-to-122.md`](./changelog/2026-12-waves-58b-to-122.md)
- Phases 1 to 7 (through `2026-11-12`): [`changelog/2026-10-to-11-phases-1-to-7.md`](./changelog/2026-10-to-11-phases-1-to-7.md)
- Historical ROADMAP 4.1 highlights & branch sync archive: [`changelog/2026-12-roadmap-highlights-archive.md`](./changelog/2026-12-roadmap-highlights-archive.md), [`changelog/2026-12-29-branch-sync-archive.md`](./changelog/2026-12-29-branch-sync-archive.md)

### 4.2. Waiting on JOY / Owner Action

The open items below require an owner product decision, external credential/policy action, or a `DOS-Me` migration promotion outside `DOS/Rate`:

- **CI / Vercel Prebuilt Infrastructure & Runtime Observability:**
  - [#438](https://github.com/DOS/Rate/issues/438) (`owner-action`): Enable `VERCEL_PREBUILT_BETA_ALIAS_ENABLED=true` once `beta.rate.vn` DNS resolves (Beta and Production CI prebuilt offload is already live with `0` Vercel build minutes).
  - [#2421](https://github.com/DOS/Rate/issues/2421) (`owner-action`): Grant Vercel runtime log read access for `metados/rate` (connector currently returns `403`).
- **Shared Database Migrations, Performance & Security (`DOS-Me`):**
  - [DOS/DOS.Me#3008](https://github.com/DOS/DOS.Me/issues/3008): Production DB tables (`rate.product_attestations` & `rate.product_attestation_revocation_outbox`) are LIVE via `PR #3031`; **only owner EOA signing (`0x310bc061...`) remains** for Mainnet `7979` `SchemaRegistry.register` + `DOSAttester.allowSchema` (deterministic `schemaUid`: `0x0ee56ee90202fbb66e55eb652516c9572c4cf3c08117a2df83477b3358791111`; kept `null` in Rate until confirmed on-chain).
  - [#1965](https://github.com/DOS/Rate/issues/1965) (`owner-action`): Composite index on `rate.reviews` for keyset review pagination (`DOS-Me` migration).
  - [#1120](https://github.com/DOS/Rate/issues/1120) (`owner-action`): Deduplicate trust-view offers when a merchant has multiple `threat_intel` rows.
  - [#1172](https://github.com/DOS/Rate/issues/1172) (`owner-action`): `DOS-Me` trigger proposal to refresh `refresh_master_market_stats` when listings relink.
  - [#1247](https://github.com/DOS/Rate/issues/1247) (`owner-action`): Global per-network rate-limit proposal for extension ingest (M2).
  - Additional open `DOS-Me` migration/approval items: [#613](https://github.com/DOS/Rate/issues/613) (vote eligibility RLS), [#594](https://github.com/DOS/Rate/issues/594) (iPhone 16e offer move), [#887](https://github.com/DOS/Rate/issues/887) (product image bucket / TGDD thumbnails), [#802](https://github.com/DOS/Rate/issues/802) (exclude bait prices from `min_price`), [#1543](https://github.com/DOS/Rate/issues/1543) (post-promotion verification), [#1150](https://github.com/DOS/Rate/issues/1150) & [#1160](https://github.com/DOS/Rate/issues/1160) (M3/M4 constraints), and [#1623](https://github.com/DOS/Rate/issues/1623) (persisting `product_points` AI verdicts).
- **Production Catalog Data & Re-key Approvals:**
  - [#1407](https://github.com/DOS/Rate/issues/1407), [#1491](https://github.com/DOS/Rate/issues/1491), [#1540](https://github.com/DOS/Rate/issues/1540): Production data re-key decisions for legacy masters (watch spellings, legacy iPad Wi-Fi vs 5G / MacBook RAM rows, and masters created prior to `#1506`/`#1508`).
  - [#1756](https://github.com/DOS/Rate/issues/1756) & [#2981](https://github.com/DOS/Rate/issues/2981): Sourced image approval to publish the iPhone 17e draft and apply 14 Wave 6/6b seeds in Production.
  - [#3575](https://github.com/DOS/Rate/issues/3575): Owner approval for Production apply of Google Place IDs (`2,363` places missing `google_place_id`, fitting free `5,000`/month Text Search Pro tier at `$0`; pacing + `429` backoff ready in `#4531`).
  - [#2973](https://github.com/DOS/Rate/issues/2973) & [#3644](https://github.com/DOS/Rate/issues/3644): Approval for Production data cleanup on legacy `vn`-province and foreign-script-only place rows.
- **Repository Security, Browser Extension Release & Product Decisions:**
  - [#191](https://github.com/DOS/Rate/issues/191): Enterprise policy enablement for GitHub Secret Scanning + Push Protection (`422` from GitHub API).
  - [#1606](https://github.com/DOS/Rate/issues/1606): Read-only Production observation table check & Chrome Web Store release for the MV3 Extension.
  - [#1625](https://github.com/DOS/Rate/issues/1625): Tracking upstream Next.js page-level `notFound()` empty error shell.
  - [#1306](https://github.com/DOS/Rate/issues/1306) & [#1311](https://github.com/DOS/Rate/issues/1311): DB-level rate limit on review vote cache invalidation and umbrella CSP tracking closure.
  - [#1531](https://github.com/DOS/Rate/issues/1531) & [#1544](https://github.com/DOS/Rate/issues/1544): Closure confirmation on One Rating & Review Form v2 umbrella tracking issues now stable in Production.

### 4.3. Active Engineering Queue (2027-01-02)

- **Wave 288 - Active Queue & Release Docs Sync (`DOS/Rate`):**
  - [#7257](https://github.com/DOS/Rate/issues/7257) (`Core`): Improve conversational Vietnamese query handling in `match_shopping_intent` (`0/50` live gap).
  - [#7258](https://github.com/DOS/Rate/issues/7258) (`Core`): Scope JSON-LD titles per `Product` in `parseJsonLdOffers` (R211 P2) and call `calculate_effective_price` in Smarty probe.
  - [#7259](https://github.com/DOS/Rate/issues/7259) (`Core`): Sync `CHANGELOG.md` and `ROADMAP.md` Section 4 through Release #211 (`66e45d51`).
- **Rate Core & Web (`DOS/Rate`):**
  - Latest release: **Wave 287 (Release #211)** via `PR #7255` -> `main` `66e45d51e5b0cccac3300ac039e7e491a91b0634`; see [`CHANGELOG.md`](./CHANGELOG.md).
  - Queued cross-repo & owner-approval items:
    - `DOS/Rate-Services#1882` (`vendor/rate` bump unlocking RS apply runbooks for `#3554`, `#3493`, `#3514`, `#3688`, `#4531`, `#4564` [`DOS/Rate-Services#1640`, `#1571`], `#4676`, and `#4699`).
    - `#3575` Google Place IDs dry-run/apply approval (`open`, `ready`).
    - `#4648` live community review/vote/alert smoke verification & `#4662` (`in-review`, unblocked for Prod verification after `DOS/DOS.Me#3242` / `#3327`).
    - [DOS/DOS.Me#3008](https://github.com/DOS/DOS.Me/issues/3008) remaining Mainnet `7979` owner EOA signing (`0x310bc061...`).
- **Catalog Data Quality & Importer (`agent:crawl` across `DOS/Rate` & `DOS/Rate-Services`):**
  - Required-spec enrichment, broken-image repair, official organization logos, and variant-split queue tracked live on Project #9 (`#2535`, `#2868`, `#2870`, `#2872`, `#3081`, `#3087`, `#3098`, `#3100`, `#3102`, `#3159`, `#3461`, `#3490`, `#3492`, `#3493`, `#3514`, `#3607`, `#3669`, `#3674`, `#3675`, `#3677`, `#3688`).

Live multi-agent dispatch board: [Project #9](https://github.com/orgs/DOS/projects/9).

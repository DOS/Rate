# 🗺️ Rate Platform Roadmap - Kiến Trúc Zero-Strapi & Open-Core 2026

> **Cập nhật lần cuối:** 2026-12-04  
> **Tech Stack chuẩn hóa:** TypeScript 7.0.2 + Next.js 16.4.5 + React 19.3 + Tailwind CSS v4 & shadcn/ui (cùng Bootstrap 5.3.8 đang chuyển tiếp) + Zod 4 (`4.6.5`) + Pure PostgreSQL 17 (Supabase Cloud `rate` schema) + Open-Core 2 Repositories (`DOS/Rate` & `DOS/Rate-Services`)  
> **GitHub Project Board (Multi-Agent Queue):** [https://github.com/orgs/DOS/projects/9](https://github.com/orgs/DOS/projects/9)  
> **Nhật ký hoàn thành chi tiết (Phases 1 -> 5):** Xem [`Docs/Resources/CHANGELOG.md`](./CHANGELOG.md)  
> **Đặc tả Mô hình Tin cậy Đánh giá (Review Trust Model v2):** Xem [`Docs/Platform/review-trust-model.html`](../Platform/review-trust-model.html)

---

## 1. Kiến Trúc 4 Tầng Chuyên Biệt (Composable 4-Layer Architecture)

Hệ thống **Rate Platform (`rate.vn`)** vận hành trên kiến trúc 4 tầng không phụ thuộc Strapi CMS hay Redis:

1. **Tầng 1 - Web BFF, Pure Domain & REST API v1 (`apps/web` trong `DOS/Rate`):**
   - Giao diện **Next.js 16.4.5** (App Router + Turbopack) + **React 19.3** + **Tailwind CSS v4 / shadcn/ui** (kết hợp Bootstrap 5.3.8 ở một số khối chuyển tiếp) + **`next-intl`** (`vi` mặc định tại `/`, `en`, `cs`, `localePrefix: 'never'`).
   - Tách biệt rõ ràng giữa **Pure Domain Module (`apps/web/src/lib/rate-domain.ts` & `rate-domain-core.ts`)** cho Client Components và **Server Data Layer (`apps/web/src/server/rate/`)** bọc `React.cache()` + `server-only`, vận hành **Item / variant / listing model** mặc định (không còn feature flag tắt/bật).
   - Quy tắc hiển thị 5 sao thống nhất (`5-star UI rule`, `DOS/Rate#2062`, `#2069`): mọi điểm đánh giá hiển thị cho người dùng (người mua, chuyên gia, lab, tiêu chí, tổng hợp) đều quy đổi về thang 5 sao; thang 10 chỉ lưu ở dữ liệu gốc và REST API công khai.
   - Cung cấp hệ thống **REST API v1** chuẩn OpenAPI 3.1.0 (`/api/v1/rate/openapi`, `/api/v1/rate/openapi.json`) gồm hơn 20 endpoints (`/products`, `/products/[slug]`, `/item-size/[slug]`, `/compare`, `/versus`, `/deals`, `/leaderboard`, `/combo-cart`, `/og`, `/merchants`, `/merchants/[id]`, `/chains/[slug]/branches`, `/lookup`, `/inspect`, `/watchlist`, `/reviews`, `/stats`, `/extension/*`), kèm **Rate Shopping MCP Server** (read-only v1.1.0) và `/llms.txt`.
2. **Tầng 2 - Open-Core Intelligence Engine (`apps/importer` & `packages/shared-data` trong `DOS/Rate`):**
   - Bao phủ **32 ngành hàng chuẩn (`ALL_CANONICAL_CATEGORY_SLUGS`)** thuộc **4 loại thực thể (`entity_type`: `product`, `service`, `place`, `organization`)**:
     - **5 ngành Core Tech (`product`):** `smartphones`, `tablets`, `laptops`, `smartwatches`, `earbuds` (10 Field Groups `specs.schema.ts`).
     - **5 ngành Wave E1 TV & Gia dụng (`product`):** `tvs`, `air-conditioners`, `refrigerators`, `washing-machines`, `air-purifiers`.
     - **2 ngành Wave E2 Tài chính & Viễn thông (`service`):** `bank-savings`, `internet-telecom`.
     - **3 ngành Wave E3 Sức khỏe, Làm đẹp & Mẹ Bé (`product`):** `supplements`, `cosmetics`, `mother-baby`.
     - **4 ngành Wave E4 Ẩm thực & Lưu trú (`place`):** `restaurants`, `cafes`, `hotels`, `homestays`.
     - **5 ngành Wave E5 Dịch vụ địa phương & Thẻ tín dụng (`place` + `service`):** `dental-clinics`, `gyms-fitness`, `spas-aesthetics`, `english-centers`, `credit-cards`.
     - **3 ngành Wave E6 Phần cứng chuyên dụng & Hạ tầng (`product` + `service`):** `monitors`, `cameras`, `vps-hosting`.
     - **4 ngành Bất động sản (`place`: `real-estate-projects` + `organization`: `real-estate-developers`, `real-estate-contractors`, `property-management`)** kèm `item_relations` (`#2088`).
     - **1 ngành Chuỗi thương hiệu (`organization`: `chains`)** kèm quan hệ `part_of_chain`, bộ lọc `sector`, và phân loại địa bàn `province`/`district` cho các ngành địa điểm (`#2104`, `#2115`).
   - Hỗ trợ **Review Criteria v7** (điện tử, `#2084`) và **Review Criteria v8** (phi điện tử & bất động sản, `#2089`) theo phiên bản bất biến trên từng đánh giá.
   - `ProductNormalizer` (phân biệt `listing_condition`, `market_region`, `ram_gb`, `storage_gb`, mã inch TV, thiết bị gia dụng), `EntityMatcher` (Item-first dedupe 3 tầng fail-closed), `AiSpecEnricher` (gắn nhãn nguồn `spec_source`, khởi tạo `draft` khi chưa kiểm chứng) và `AiReviewAnalyzer` (chấm điểm 6 trục, làm mượt Bayesian $k=3, \mu_0=3.80$, phát hiện sao chép 3-shingle và tách rủi ro kép gian hàng).
3. **Tầng 3 - Private Anti-Detect Scraper & Queue Worker (`DOS/Rate-Services`):**
   - Hỗ trợ **22 sàn TMĐT và chuỗi bán lẻ Việt Nam** (`EXTENSION_CAPABILITY_MATRIX` / `/deals`): 10 sàn cốt lõi (`shopee`, `lazada`, `tiki`, `tiktok`, `cellphones`, `tgdd`, `fptshop`, `hoangha`, `didongviet`, `phongvu`) và 12 chuỗi mở rộng Wave 1-3 (`dienmayxanh`, `topzone`, `gearvn`, `nguyenkim`, `shopdunk`, `hacom`, `clickbuy`, `viettelstore`, `pico`, `mediamart`, `memoryzone`, `anphatpc`).
   - Bao gồm `MultiPlatformScraper`, `SmartJobSeeder`, `MultiPlatformSearchDiscovery`, `PriceAlertEvaluator` (kèm worker gửi email cảnh báo giá chuẩn RFC 8058), `PriceAnomalyAuditor`, `MerchantRiskAuditor`, `ReviewBurstAuditor` và `PriceSpreadAuditor` dùng chung `@repo/crawlers` qua submodule `vendor/rate`.
4. **Tầng 4 - Database, Atomic Queue & In-DB Trigger Engine (`Supabase Cloud PostgreSQL 17` - Schema `rate`):**
   - Sổ cái migration duy nhất tại `DOS-Me/supabase/migrations/` (bản sao tham chiếu Open-Core đặt tại `supabase/migrations/`).
   - Mô hình **Item / variant / listing** đang hoạt động trực tiếp trên Production (`rate.items` -> `rate.master_products` -> `rate.products`), hỗ trợ `rate.item_relations`, `rate.extension_observations`, `rate.price_history`, `rate.reviews`, `rate.review_flags`, `rate.review_votes`.
   - Hàng đợi nguyên tử `FOR UPDATE SKIP LOCKED` kèm `claim_token`, RPC cách ly quyền tối thiểu (`enqueue_crowd_verify_signal`, `refresh_master_market_stats`, `refresh_master_product_rating`, `search_master_products`, `get_category_brand_facets`, và các RPC Item model).

---

## 2. Tóm Tắt Các Giai Đoạn Đã Hoàn Thành (Xem Chi Tiết Tại [`CHANGELOG.md`](./CHANGELOG.md))

- [x] **Phase 1 - Nền Tảng Database PostgreSQL 17 & Schema 2 Tầng:** Khởi tạo `rate` schema, hàng đợi `crawl_jobs`, schema Zod 10 nhóm thông số và hàm `match_master_product`.
- [x] **Phase 2 - Pipeline Cào Dữ Liệu, Dedupe & AI Spec Enricher:** Xây dựng `ProductNormalizer`, `EntityMatcher`, `AiSpecEnricher` đa LLM và `queue-worker` chống trùng lịch sử giá.
- [x] **Phase 3 - AI Review Intelligence, Dual Risk Score & JReviews Voting:** Phân loại 5 nhóm cờ đánh giá, tách `dosafe_risk_score` / `review_risk_score` và bình chọn đánh giá có trọng số.
- [x] **Phase 4 - Trải Nghiệm Directory 5 Ngành Hàng, So Sánh 1v1, Deal Radar & Kiến Trúc Next.js 16 (`4.1 -> 4.78`):** Hoàn thiện toàn bộ giao diện 5 ngành hàng, `/leaderboard`, `/compare`, `/compare/[versus]`, `/deals`, `/inspect`, `/merchants`, `/watchlist`, `/developers` và đồng bộ Deal Radar.
- [x] **Phase 5 - Đa Sàn 10/10 Nền Tảng, Browser Extension MV3 & Kiểm Toán Tự Động (`5.1 -> 5.20`):** Mở rộng 10 sàn TMĐT/đại lý đầu tiên, tiện ích mở rộng Chrome MV3 Shadow DOM + Side Panel, hợp nhất engine qua submodule `vendor/rate` và dọn sạch di sản Strapi.

---

## 3. Lộ Trình Đang Triển Khai & Sắp Tới (Phase 6 & Phase 7)

### 🛡️ Phase 6: Củng Cố Bảo Mật, Hiệu Năng DB & Review Trust Model v2

- [x] **6.1. Review Trust Model v2 P1/P2/P3/P4 & Giao Diện 6 Trục Minh Bạch (`DOS/Rate#162`, `#166`, `#169`, `#184`):**
  - Chấm điểm 6 trục (`Authenticity`, `Independence`, `Depth`, `Reviewer`, `Context`, `Community`), định tuyến bình luận thuần vận chuyển về gian hàng (`E = 0`), phát hiện mâu thuẫn sao - cảm xúc, làm mượt điểm sản phẩm bằng **Bayesian Shrinkage ($k=3, \mu_0=3.80$)** kèm nhãn độ tin cậy, cổng chặn độ tin cậy điểm tổng hợp (`userConfidence >= 0.6`), xếp hạng **Wilson Lower Bound**, cảnh báo phân bố sao bất thường và hiển thị đầy đủ huy hiệu 6 trục + nhãn tài trợ trên `JReviewsSection.tsx`.
- [x] **6.2. Khóa Quyền Tối Thiểu, Ranh Giới `server-only`, Chống CSV Formula Injection 16/16 & Tách CLI Backfill (`DOS/Rate#159`, `#163`, `#168`, `#170`, `#172`, `#173`, `#174`, `#175`, `#185`, `#188`):**
  - Loại bỏ `SUPABASE_SERVICE_ROLE_KEY` khỏi đường đọc/ghi Web public (`extension/ingest` gọi RPC `rate.enqueue_crowd_verify_signal`), cưỡng chế `import 'server-only'` trên toàn bộ module `src/server/rate/*`, tách `@/lib/rate-domain` cho 100% Client Components, chuẩn hóa `escapeCsvCell` / `buildSafeCsvContent` trên toàn bộ **16/16** thành phần xuất CSV, tách riêng `apps/importer/src/shopee/jobs/backfill-specs.ts` (mặc định `dry-run`, yêu cầu `--apply` để ghi DB), và xử lý triệt để toàn bộ cảnh báo Dependabot (`0` open alerts).
- [x] **6.3. Chuẩn Hóa Thủ Tục SQL, Chỉ Mục BRIN/GIN & Đẩy Lọc Xuống PostgreSQL (`DOS/Rate#176`, `#177`, `#178`, `#188`):**
  - Cố định `SET search_path = ''`, `SECURITY INVOKER` cho các hàm/view đọc công khai, chỉ mục BRIN trên `price_history(recorded_at)`, `ON DELETE RESTRICT` bảo vệ lịch sử khi lưu trữ gian hàng, hàm chuẩn `refresh_master_market_stats`, chống flood cả `INSERT` lẫn `UPDATE` trên `review_votes`, và đẩy lọc/phân trang danh mục xuống `get_category_directory_facets_v1` + `search_catalog_products_v1`.
- [ ] **6.4. Đồng Bộ Migration Ledger Sang `DOS-Me` & Kiểm Thử Replay Tự Động (Audit C9 / K1 - `DOS/Rate#193`, `#226`, `#302`, `DOS/DOS.Me#1239`):**
  - [x] Replay PostgreSQL 17 cho bản copy tham chiếu chạy trong CI (`pnpm test:migrations`) và kiểm tra drift (`pnpm check:migrations`).
  - [x] Đưa các migration `rate` lên Production thông qua PR promote `DOS-Me` do JOY duyệt: criteria ratings (`DOS/DOS.Me#1494`), review submission v2 (`#1500`), review value score (`#1520`), search rating (`#1537`), review AI points (`#1553`), extension observations 22 nền tảng (`#1561`, `#1879`), review author keys (`#1585`), Wave E1-E6, Item Model M0+M1+M2 (`DOS/DOS.Me#2045`), và `item_relations` + Real Estate (`DOS/Rate#2088`).
  - [ ] Đang chờ xử lý / duyệt phía `DOS-Me` & JOY: [#613](https://github.com/DOS/Rate/issues/613) (vote eligibility trong RLS), [#594](https://github.com/DOS/Rate/issues/594) (iPhone 16e offer move), [#887](https://github.com/DOS/Rate/issues/887) (product image bucket), [#802](https://github.com/DOS/Rate/issues/802) (loại giá mồi khỏi `min_price`), [#1120](https://github.com/DOS/Rate/issues/1120) (trùng lặp trong trust view), [#1172](https://github.com/DOS/Rate/issues/1172) (trigger cập nhật stats khi đổi listing), [#1247](https://github.com/DOS/Rate/issues/1247) (giới hạn global per-network cho extension ingest), [#1965](https://github.com/DOS/Rate/issues/1965) (composite index trên `rate.reviews` cho keyset pagination), [#1543](https://github.com/DOS/Rate/issues/1543) (post-promotion check), và [#1160](https://github.com/DOS/Rate/issues/1160) (M3/M4 unknown-variant collapse & constraints).
- [ ] **6.5. Bảo Vệ Nhánh & Quét Bí Mật Trên GitHub (`DOS/Rate` - Audit K3 - `DOS/Rate#191`):**
  - [x] Dependabot security updates, CodeQL Advanced Setup trên `push` (`dev`/`main`) + lịch quét hàng tuần (`.github/workflows/codeql.yml`, `#4179`), gitleaks trên mỗi PR (`#305`), và Branch Rulesets (`dev-main-light`, `main-release`, `#1073`).
  - [x] Vercel Production Guard (`scripts/vercel-production-guard.mjs`, `#2087`): chỉ cho phép build production từ `DOS/Rate@main` qua Git integration.
  - [ ] Secret Scanning + Push Protection ([#191](https://github.com/DOS/Rate/issues/191)): API trả `422` "blocked by an enterprise policy"; cần chủ enterprise mở policy hoặc gắn cấu hình "Secret Protection enabled" của org cho repo.
- [x] **6.6. Khóa Đường Ghi Công Khai Theo Người Dùng & Phiên Cookie (`DOS/Rate#155`, `#194` - Audit K1, K2, C4, T13):**
  - `POST /api/v1/rate/reviews` và `/watchlist` bắt buộc đăng nhập, gọi RPC dưới quyền người dùng (không còn service role), mã lỗi RPC -> 403/409/422/429. Client service role tách sang `@repo/shared-data/server` (ESLint cấm trong `apps/web`).
  - Phiên đăng nhập lưu trong cookie qua `@supabase/ssr`; `proxy.ts` (Next.js 16) refresh phiên; request dùng cookie phải cùng origin.
- [x] **6.7. Nền Tảng Tooling 2026 (`DOS/Rate#192`, `#195`, `#196`, `#234`, `#238`, `#239`, `#240`, `#261`, `#263`):**
  - Pin GitHub Actions theo SHA, secret ra khỏi hash của Turbo; Zod 4 toàn monorepo; ESLint 9 flat config cưỡng chế `eslint . --max-warnings 0`; extension bundle bằng esbuild; bật React Compiler; logger JSON che secret/email.
- [x] **6.8. Đa Ngôn Ngữ Đầy Đủ (`DOS/Rate#241`, `#251`-`#255`, `#265`, `#266`, `#271`, `#272`, `#276`, `#279`):**
  - Một catalog `next-intl` (`vi.json`, `en.json`, `cs.json`, client chỉ nhận namespace cần dùng `#250`), bổ sung đầy đủ chuỗi cho toàn bộ 32 ngành hàng, 22 nền tảng và giao diện `product`/`service`/`place`/`organization`.
- [x] **6.9. Củng Cố Toàn Diện Open-Core Engine & Rate-Services (`DOS/Rate#215`, `#259`, `#261` & `DOS/Rate-Services#45`-`#55`):**
  - `strict: true` + `no-explicit-any: error` toàn bộ TypeScript, `ScrapedProductSchema` (Zod 4), `z.toJSONSchema()` strict JSON schema, `sanitizeAiGeneratedText`, `DomainTokenBucketLimiter` + `PlatformCircuitBreaker`, `StructuredLogger` che secret/PII, và gắn `algorithmMeta` cho toàn bộ 4 Auditor.
- [x] **6.10. Quy Trình Nhận Task Đa Agent Được Cưỡng Chế (`DOS/Rate#325`-`#429`, `#1673`-`#1678`, `#1806`):**
  - `labels.yml`, check bắt buộc `task-claim` (`dev-task-claim`), atomic per-session claim lock `refs/claims/<n>` qua `board.mjs` (hỗ trợ `claude:`, `antigravity:`, `qwen:`), tombstone release và promoter guard trong `promote.mjs`.
- [x] **6.11 & 6.12. Củng Cố Ranh Giới Dữ Liệu Đầu Vào Toàn Hệ Thống (`DOS/Rate#522`-`#586`, `#823`-`#1056`):**
  - Trần miền giá trị và kiểm tra số hữu hạn ở mọi tầng; URL chỉ HTTP(S); listing hết hàng không có giá được ghi `listing_unavailable` thay vì lỗi.
- [ ] **6.13. Security headers & API hardening (PRs #957, #1312-#1324, #1408, #1618, #1961-#1964):**
  - [x] `SUPABASE_SECRET_KEY`, fixed public API error messages, rate-limited inspect/lookup, bounded uncached review cursor reads (`#1961` / `#2000`), scoped review revalidation & report reasons (`#1962`, `#1963` / `#1999`), review photo host allowlist (`#1964` / `#1997`), và `script-src` enforced trên ISR pages qua page meta CSP (`#1323`).
  - [ ] Còn mở: CSP strict nonce policy đang ở chế độ Report-Only ([#1311](https://github.com/DOS/Rate/issues/1311), [#1348](https://github.com/DOS/Rate/issues/1348)); vote review cần rate limit cấp DB ([#1306](https://github.com/DOS/Rate/issues/1306)).
- [x] **6.14. Production grants check ([#1173](https://github.com/DOS/Rate/issues/1173)):**
  - Quyền và policy trên Production cho `review_votes` và các hàm refresh khớp thiết kế; kết nối Supabase cho phép `SELECT` read-only để kiểm chứng sau promote.

### 🚀 Phase 7: Mở Rộng Độ Phủ Thật, Item Model Live, 32 Ngành Hàng & AI Shopping

- [ ] **7.1. Mở Rộng Phủ Dữ Liệu Thật (Provenance-Verified Catalog):**
  - Vận hành định kỳ `scheduled-crawler.yml` trên `DOS/Rate-Services`, Wave 1 & Wave 2 sourced seeds cho smartphones, tablets, laptops, watches, earbuds (`#1738`, `#2023`, `#2024`, `#2026`, `#2047`, `#2049`, `#2050`), và predicate publish tự động cho bản nháp có nguồn kiểm chứng (`#2001`). Wave 3, 4, 4b và 5 sourced seeds cho TV, màn hình, tủ lạnh, máy giặt, điều hòa, máy lọc không khí và camera (`#2386`, `#2292`, `#2435` / `#2439`, `#2432` / `#2436`), kèm Wave 3 apply lên Production. Còn mở: [#1756](https://github.com/DOS/Rate/issues/1756) (ảnh & publish bản nháp iPhone 17e); ảnh sản phẩm của các key đã seed (seed nguồn không mang ảnh, cần nguồn ảnh khác).
- [x] **7.2. Bộ Kiểm Thử Hành Vi Route Handlers Toàn Diện (`DOS/Rate#179`, `#187`):**
  - Kiểm thử trực tiếp `NextRequest -> NextResponse` trên toàn bộ REST API v1 endpoints (bao gồm `/deals`, `/leaderboard`, `/versus`, `/combo-cart`, `/og`, `/item-size/[slug]`, `/reviews/[id]`, `/watchlist/unsubscribe`, `/extension/*`, `/api/health`).
- [x] **7.3. Tối Ưu Hóa Cache Đa Tầng Next.js 16 (`withRateDataCache` & `/api/v1/rate/revalidate` - `DOS/Rate#186`):**
  - Kết hợp `React.cache()` với `unstable_cache` (`cache-tags.ts`), `POST /api/v1/rate/revalidate` xác thực `timingSafeEqual` và tự động gọi revalidate từ `DOS/Rate-Services`.
- [x] **7.4. Kiểm Thử E2E Hermetic Trên Trình Duyệt (`DOS/Rate#312`, `#317`, `#2011`):**
  - `pnpm test:e2e` dựng PostgreSQL 17 từ `supabase/migrations`, chạy PostgREST sau proxy `/rest/v1`, build production và chạy Playwright (kẹp tối đa 2 workers khi chạy local theo `#2011`).
- [x] **7.5. Type Schema `rate` Sinh Từ Migration (`DOS/Rate#313`, `#320`, `#330`, `#331`):**
  - `pnpm gen:db-types` & `pnpm check:db-types` chặn drift trong CI; mọi client Supabase của web có type `Database`.
- [x] **7.6 & 7.7. HTTP Status Đúng, Không Cache Lỗi & Dọn Stack E2E (`DOS/Rate#316`-`#336`, `#417`, `#419`):**
  - Loại bỏ soft 404, ném `RateDataUnavailableError` khi DB lỗi, chia lô `in()`, tự dọn container/network `rate-e2e-<pid>` mồ côi.
- [x] **7.8. Khả Năng Tiếp Cận WCAG 2.1 AA Có Cổng Kiểm Thử (`DOS/Rate#362`, `#413`, `#421`, `#425`):**
  - Token `--rate-ink-*` đạt tối thiểu 4,5:1 và `e2e/a11y.spec.ts` chạy axe trên toàn bộ trang công khai.
- [ ] **7.9. Honest catalog data and SEO (`#733`-`#1703`, `#1818`, `#2043`, `#2380`, `#2392`):**
  - [x] Kiểm tra toàn vẹn liên kết `rate.vn` (404 nội bộ, chuỗi redirect, sitemap và canonical, `#2380`) đã xong; báo cáo hụt dữ liệu theo ngành hàng (`#2428`, `#2430`, `#2462`) tính khoảng trống thông số ở master thay vì ở dòng Item.
  - [x] Trên Production: spec templates theo ngành hàng, không bịa thông số, 404 tiếng Việt tĩnh (`#1627`), quy tắc 3 offer / median cho Deal Radar (`#1630`, `#1660`, `#1670`), loại giá mồi/hết hàng (`#1690`-`#1703`, `#1818`), canonical Item URLs trong Deal Radar (`#2043`).
  - [ ] Còn mở: [#2392](https://github.com/DOS/Rate/issues/2392) (sửa URL trích dẫn chuyên gia có tiền tố `/vi`: writer đã sửa ở `DOS/Rate-Services#1470` / `#1473` và `rate.expert_citations` đã ghi lại trên Production, còn khoảng 73 dòng `chains` trong `rate.item_relations.source_url` và bước kiểm đếm `SELECT` cuối); [#1625](https://github.com/DOS/Rate/issues/1625) (page-level `notFound()` empty error shell upstream Next.js); [#887](https://github.com/DOS/Rate/issues/887) (TGDD thumbnails chờ image bucket bên `DOS-Me`).
- [x] **7.10. Item / variant / listing model (ACTIVE IN PRODUCTION):**
  - [x] Thiết kế, shared schemas, item-first matcher, trang Item (`/category/item-slug?v=variant`), catalog grouping, compare, versus, watchlist, sitemap, API (`group=item`, `/api/v1/rate/item-size/[slug]`), và E2E hoàn tất.
  - [x] **Đã lên Production:** Migrations M0+M1+M2 (`DOS/DOS.Me PR #2045`) và cờ luôn bật mặc định (`DOS/Rate#1984`, `PR #1985` -> `dev` `f4642646`, promote `PR #1988` -> `main` `4d2f0d63`, xóa biến `RATE_ITEM_MODEL=off` và dọn sạch nhánh chết `isItemModelOn()` ở `#2096`).
  - [ ] Follow-up còn mở: M3/M4 cleanup ([#1160](https://github.com/DOS/Rate/issues/1160)) và re-key key cũ ([#1123](https://github.com/DOS/Rate/issues/1123)).
- [ ] **7.11. One rating, Criteria v7/v8, 5-Star UI Rule, Pros/Cons & Review Quality ([#1531](https://github.com/DOS/Rate/issues/1531)):**
  - [x] Một điểm lưu trữ `rating_score`, hệ thống tiêu chí theo ngành hàng nâng cấp lên **v7** (điện tử, `#2084`) và **v8** (phi điện tử & bất động sản, `#2089`), quy tắc hiển thị **5 sao thống nhất** trên mọi bề mặt UI (`#2062`, `#2069`), làm tròn nhất quán, khối ưu/nhược điểm (`#1655`), trích dẫn nguồn đánh giá chuyên gia (`#2032`), ảnh review + biểu đồ phân bố 5->1 sao + keyset pagination (`#1931`, `#1942`), sửa/xóa review cá nhân & phản hồi của người bán (`#2015`), hộp tóm tắt review gọn (`#2083`), và review form v2 (`#1544` đã kiểm chứng live trên `rate.vn`, issue đang mở theo dõi hoàn tất).
  - [ ] Còn mở: [#1623](https://github.com/DOS/Rate/issues/1623) (lưu `product_points` AI verdict chờ duyệt migration bên `DOS-Me`).
- [ ] **7.12. Browser extension như nguồn dữ liệu & 22 nền tảng Việt Nam ([#1175](https://github.com/DOS/Rate/issues/1175), M2 [#1606](https://github.com/DOS/Rate/issues/1606)):**
  - [x] Mở rộng lên **22 sàn TMĐT & chuỗi bán lẻ Việt Nam** (`EXTENSION_CAPABILITY_MATRIX`, `#1859`, `#1889`), MV3 3.1 side panel với origin badges, combo cart bridge (`#1899`), cảnh báo bẫy giá khi checkout & ghim cảnh báo 1 chạm (`#1878`), hỗ trợ 32 ngành hàng (bao gồm `chains` qua `#2115`), thực thể `organization`, giá theo đơn vị PCT và thang 5 sao (`#2099`, `#2115`).
  - [ ] Còn mở: [#1606](https://github.com/DOS/Rate/issues/1606) (kiểm tra read-only bảng observation trên Prod + phát hành bản Chrome Web Store mới), [#1247](https://github.com/DOS/Rate/issues/1247) (giới hạn global per-network).
- [ ] **7.13. Hiệu năng, Tailwind CSS v4 + shadcn/ui & Giao diện ([#1440](https://github.com/DOS/Rate/issues/1440), `#1987`-`#2016`):**
  - [x] Tích hợp Tailwind CSS v4 + shadcn/ui primitives và đồng bộ UI trên Navbar, Product Detail, Category Catalog, ProductCard, HeroSearchInspector, Compare, Leaderboard, Deals, Merchants, Inspect, Watchlist (`#1987`, `#2004`, `#2005`, `#2012`, `#2016`), tối ưu bundle và ngân sách hiệu năng mobile E2E.
  - [ ] Còn mở: [#392](https://github.com/DOS/Rate/issues/392) (native dark theme - quyết định sản phẩm).
- [ ] **7.14. Normalizer re-key data steps (`Docs/Proposals/2026-10-30-rekey-decisions.md`):**
  - [x] Phía code đã merge (CHANGELOG 6.12) và có dry-run read-only (`#1456`); job re-key ghi `previous_slugs` trên Item còn lại đã vào `dev` (`#2390` / `#2396`).
  - [x] Bản chụp trước khi ghi và chế độ `--revert` ([#2460](https://github.com/DOS/Rate/issues/2460), PR `#2463`) và sửa đếm `id` trên `place_details` ([#2511](https://github.com/DOS/Rate/issues/2511), PR `#2513`) đã lên `main` (promote 2026-12-04, `951c977e`).
  - [ ] Còn mở: lần apply 11 key lên Production chờ JOY duyệt (Rate Services giữ bước apply).
  - [ ] Dữ liệu Production chờ JOY quyết định: [#1407](https://github.com/DOS/Rate/issues/1407) (watch spellings), [#1441](https://github.com/DOS/Rate/issues/1441) (gift words in keys), [#1491](https://github.com/DOS/Rate/issues/1491) (iPad Wi-Fi vs 5G và MacBook RAM), [#1540](https://github.com/DOS/Rate/issues/1540) (masters keyed trước `#1506`/`#1508`).
- [x] **7.15. Mở Rộng 32 Ngành Hàng Chuẩn & 4 Loại Thực Thể (`product`, `service`, `place`, `organization`):**
  - [x] Hoàn thiện routes, schema, normalizer, custom_fields, filters và giao diện cho Wave E1 (`tvs`, gia dụng, `#1904`, `#2063`, `#2068`), Wave E2 (`bank-savings`, `internet-telecom`), Wave E3 (`supplements`, `cosmetics`, `mother-baby`, `#1907`, `#1908`), Wave E4 (`restaurants`, `cafes`, `hotels`, `homestays`), Wave E5 (`dental-clinics`, `gyms-fitness`, `spas-aesthetics`, `english-centers`, `credit-cards`, `#1938`, `#1969`), Wave E6 (`monitors`, `cameras`, `vps-hosting`, `#1977`), 4 ngành Bất động sản + `item_relations` (`#2088`), và danh mục chuỗi `chains` + phân loại địa bàn `province`/`district` (`#2104`, `#2115`), kèm tổng quát hóa copy đa ngành trên toàn site (`#2075`, `#2078`, `#2081`).
- [x] **7.16. AI Shopping MCP, Dynamic OG Truth Cards & Combo Cart Optimizer:**
  - [x] Read-only Rate Shopping MCP Server (`/api/mcp`, v1.1.0) & `/llms.txt` (`#1870`, `#1900`).
  - [x] Dynamic PNG Truth Cards tại `/api/v1/rate/og` cho `product`, `versus`, `deals`, `combo` (`#1868`, `#1902`).
  - [x] Multi-Store Combo Cart Exact Optimizer (`/api/v1/rate/combo-cart` & `/watchlist?items=`, `#1884`, `#1886`), hiệu quả giá thực (`#1885`), EU Omnibus 30-day floor audit (`#1869`), và RTINGS-style use-case presets (`#1867`).
- [ ] **7.17. Định Dạng Số & Ngày Theo Ngôn Ngữ Và Nhận Task CI (2026-12-02/03):**
  - [x] Số thập phân đúng ngôn ngữ trên web và extension: dấu phẩy cho `vi` ở phần trăm, điểm và nhãn chuỗi (`#2377`, `#2413`, `#2425`, `#2431`), gồm thẻ Deal Radar, `/inspect`, trang sản phẩm, thanh trượt giá và thẻ OG.
  - [x] Chính sách `pull_request_target` của check `task-claim` được sửa sau sự cố `startup_failure` chặn mọi PR vào `dev` (`#2385`); Item roll-up late-apply và repair đã lên Production (`DOS/DOS.Me#2159`, tham chiếu `DOS/DOS.Me#2144`).
  - [x] Backfill không còn ghi `null` đè giá trị đã lưu và bỏ qua diff rỗng (`#2461`, PR `#2464`).
  - [x] Định dạng số và ngày chuẩn cho `en` ([#2441](https://github.com/DOS/Rate/issues/2441), PR `#2442`) đã lên Production và được kiểm tra trực tiếp trên `rate.vn` ngày 2026-12-04: `8,690,000 ₫`, `Dec 3, 2026` trên trang chủ, bảng xếp hạng và trang sản phẩm `en`, không còn số dạng `vi` trong văn bản hiển thị.
  - [ ] Còn mở: [#2421](https://github.com/DOS/Rate/issues/2421) (rà lỗi runtime Production sau đợt promote 2026-12-03) đang bị chặn vì connector Vercel trả `403` cho `metados/rate` và không đọc được runtime log.
- [ ] **7.18. Độ Chính Xác Dữ Liệu Importer: Key, Place Và Item Roll-up (2026-12-03/04):**
  - [x] Item roll-up: job publish gọi `refresh_item_stats` ngay sau khi publish master nên Item không còn giá `0` ([#2530](https://github.com/DOS/Rate/issues/2530), PR `#2536`, đã lên `main`); job sửa `refresh-item-rollups.ts` (dry run, `--apply --expect`) đã sẵn. Kiểm tra Production 2026-12-04: 3 Item DJI còn lệch roll-up, Rate Services giữ bước repair.
  - [x] Key normalizer: tên bị cắt ở dấu ngoặc và mã màu lọt vào key tủ lạnh, máy giặt ([#2532](https://github.com/DOS/Rate/issues/2532), PR `#2538`); Apple Watch bản cellular tách key riêng và không khớp mờ nhầm giai đoạn sữa công thức ([#2535](https://github.com/DOS/Rate/issues/2535) một phần, PR `#2540`; phần còn lại ở [#2543](https://github.com/DOS/Rate/issues/2543)); fuzzy match từ chối khi mã model hoặc cỡ màn hình xung đột (PR `#2603`). Đã lên `main`.
  - [x] Seed theo key Production: 4 seed điện tử (AirPods Pro 2, WF-1000XM5, WF-1000XM6, Watch Ultra 3) dùng đúng key sau re-key M0, một lần chạy seed không còn tạo master thứ hai ([#2609](https://github.com/DOS/Rate/issues/2609), PR `#2622`, đã vào `dev`).
  - [x] Test importer được tự dò thay cho một chuỗi lệnh `package.json` viết tay, hết xung đột lặp lại khi merge ([#2600](https://github.com/DOS/Rate/issues/2600), PR `#2605`, đã vào `dev`).
  - [x] Place: một địa điểm không còn thành hai master khi tỉnh được resolve khác nhau; có danh tính không phụ thuộc tỉnh, job lập kế hoạch gộp read-only, cờ `--place-duplicates` cho job re-key và cảnh báo khi ingest ([#2533](https://github.com/DOS/Rate/issues/2533), PR `#2539`, đã lên `main`).
  - [ ] Còn mở: chặn publish place có tỉnh `vn` hoặc tên không có chữ Latin, tự suy tỉnh từ địa chỉ ([#2534](https://github.com/DOS/Rate/issues/2534), PR `#2542` đang review); ngăn trùng ngay lúc khớp cần thay đổi bên `DOS/Rate-Services` (ghi trong [#2533](https://github.com/DOS/Rate/issues/2533)); gộp 24 master place trùng và sửa 24 + 6 place Production chờ JOY duyệt.
  - [ ] Còn mở: độ mới của offer, offer còn hàng quá 14 ngày không còn tính là hiện hành ([#2531](https://github.com/DOS/Rate/issues/2531), PR `#2544` đang review) và bước tiếp theo cho metadata trang sản phẩm và thẻ OG của nhóm Item dùng offer còn mới ([#2599](https://github.com/DOS/Rate/issues/2599)).
  - [ ] Còn mở: key sữa công thức theo cỡ gói, Samsung Watch8 và tiêu đề master ([#2543](https://github.com/DOS/Rate/issues/2543), PR `#2602` đang review); nguồn cho seed riêng của 16 bản nháp điện tử ([#2608](https://github.com/DOS/Rate/issues/2608)).
  - [ ] Quyết định của JOY (2026-12-04) cho [#2609](https://github.com/DOS/Rate/issues/2609): 8 bản nháp không ghi dung lượng (`iphone-duo`, `ipad-air-m4-11` và `-13`, `galaxy-tab-a11`, `macbook-air-m5-13`, `macbook-pro-m5-max-14` và `-16`, `oppo-a7-pro`) giữ master riêng, không ghép vào biến thể seed cho đến khi crawl đọc được dung lượng.

---

## 4. Status On 2026-12-04

- **Nhánh `main`:** `4af0b4ef` (promote ngày 2026-12-04, gồm `951c977e` đã kiểm tra trực tiếp trên `rate.vn`).
- **Nhánh `dev`:** `16d99cf9` (ngày 2026-12-04), nối tiếp mốc `main` `4a416b06` (PR `#2125`, promote 2026-12-02, đợt `#2097`-`#2123`), bao gồm **32 ngành hàng chuẩn** (danh mục chuỗi `chains` + phân loại địa bàn `province`/`district` từ `#2104` / `#2115`), tiêu chí v7/v8 động trên Leaderboard, Versus, MCP và OpenAPI (`#2116`, `#2124`), và parity cho `AiReviewAnalyzer` (`#2123`).

### 4.1. Highlights Đã Lên Production Gần Đây (2026-11-18 -> 2026-12-02)

- **Item Model Live (`#1985`, `PR #1988`, `DOS/DOS.Me#2045`):** `rate.items` và URL Item chuẩn hoạt động mặc định trên `rate.vn` không cần feature flag; các nhánh chết `isItemModelOn()` được dọn bỏ (`#2096`).
- **32 Ngành Hàng & 4 Loại Thực Thể (`#1904`-`#2115`):** Mở rộng từ 5 ngành công nghệ lên 32 ngành chuẩn (`product`, `service`, `place`, `organization`), hỗ trợ `custom_fields`, `item_relations`, 4 ngành Bất động sản, danh mục chuỗi `chains`, và bộ lọc địa bàn `province`/`district` (`#2104`, `#2115`).
- **Hệ Thống Đánh Giá v7/v8 & Quy Tắc 5 Sao (`#2062`, `#2069`, `#2084`, `#2089`, `#2116`, `#2123`):** Tiêu chí đánh giá v7/v8 động trên Leaderboard/Versus/MCP/OpenAPI/OG, hiển thị đồng nhất thang 5 sao trên toàn bộ UI, trích dẫn chuyên gia (`#2032`), sửa/xóa đánh giá + phản hồi gian hàng (`#2015`), ảnh review + keyset pagination (`#1931`, `#1942`), và parity `chains` cho `AiReviewAnalyzer`.
- **22 Sàn TMĐT & Chuỗi Bán Lẻ (`#1859`, `#1889`, `#1878`, `#1899`):** Mở rộng từ 10 lên 22 nền tảng trên `/deals` và Extension MV3 3.1.
- **AI & Tối Ưu Mua Sắm (`#1867`-`#1902`):** Rate Shopping MCP Server v1.1.0, `/llms.txt`, `/api/v1/rate/og`, `/api/v1/rate/combo-cart`, cảnh báo giá RFC 8058 (`#1877`, `#1879`).
- **UI Modernization (`#1987`-`#2016`):** Chuyển đổi các bề mặt lõi sang Tailwind CSS v4 + shadcn/ui primitives.
- **Toàn Vẹn Liên Kết & Số Theo Ngôn Ngữ (2026-12-02/03):** Kiểm tra liên kết `rate.vn` (`#2380`), dấu phẩy thập phân `vi` (`#2377`, `#2413`, `#2425`, `#2431`), Item roll-up repair trên Production (`DOS/DOS.Me#2159`), và `expert_citations` được ghi lại URL chuẩn không còn `/vi` (`#2392`, `DOS/Rate-Services#1470`).
- **Seed Có Nguồn Wave 3 -> 5:** Wave 3 apply, Wave 4b cho tủ lạnh, máy giặt, điều hòa, máy lọc không khí (`#2435` / `#2439`), báo cáo hụt dữ liệu theo ngành hàng (`#2428`, `#2430`, `#2462`); Wave 5 cho TV và màn hình đã lên Production (`#2432` / `#2436`): 17 master TV và màn hình đã publish, có thông số và hiển thị trên `rate.vn`.
- **Số `en`, Key An Toàn Và Dữ Liệu Importer (2026-12-03/04):** định dạng số và ngày chuẩn cho `en` (`#2441`), bản chụp và `--revert` cho job re-key (`#2460`, `#2511`), Item roll-up sau publish (`#2530`), sửa key normalizer (`#2532`, `#2535`, `#2603`) và danh tính place không phụ thuộc tỉnh (`#2533`); chi tiết ở mục 7.18.

### 4.2. Waiting on JOY / Owner Action

Các hạng mục dưới đây cần quyết định của JOY hoặc thao tác trên hạ tầng / `DOS-Me` (không thể tự xử lý trong `DOS/Rate`):

- **DB Migrations & Hiệu Năng / Bảo Mật (`DOS-Me`):**
  - [#1965](https://github.com/DOS/Rate/issues/1965): Composite index trên `rate.reviews` cho keyset review pagination (chỉ JOY / `DOS-Me`).
  - [#1120](https://github.com/DOS/Rate/issues/1120): Chống trùng lặp offer trong trust view khi gian hàng có nhiều nguồn `threat_intel`.
  - [#1172](https://github.com/DOS/Rate/issues/1172): Proposal trigger `DOS-Me` tự động cập nhật `refresh_master_market_stats` khi listing đổi liên kết.
  - [#1247](https://github.com/DOS/Rate/issues/1247): Proposal giới hạn global per-network cho extension ingest (M2).
  - [#613](https://github.com/DOS/Rate/issues/613) (vote eligibility RLS), [#594](https://github.com/DOS/Rate/issues/594) (iPhone 16e offer move), [#887](https://github.com/DOS/Rate/issues/887) (product image bucket / TGDD thumbnails), [#802](https://github.com/DOS/Rate/issues/802) (loại giá mồi khỏi `min_price`), [#1543](https://github.com/DOS/Rate/issues/1543) (post-promotion check), [#1160](https://github.com/DOS/Rate/issues/1160) (M3/M4 cleanup), [#1623](https://github.com/DOS/Rate/issues/1623) (lưu `product_points` AI verdict).
- **Dữ Liệu Catalog & Re-key:**
  - [#1123](https://github.com/DOS/Rate/issues/1123): Migrate `model_key` đã lưu cho earbuds và Watch Ultra 3 sang chuẩn normalizer mới.
  - [#1441](https://github.com/DOS/Rate/issues/1441): Kế hoạch re-key khi chuỗi không phải Apple bị dính từ quà tặng (cùng [#1407](https://github.com/DOS/Rate/issues/1407), [#1491](https://github.com/DOS/Rate/issues/1491), [#1540](https://github.com/DOS/Rate/issues/1540)).
  - [#1756](https://github.com/DOS/Rate/issues/1756): Tìm ảnh hợp lệ và publish bản nháp iPhone 17e.
  - Apply 11 key re-key lên Production (job `#2390`): chờ JOY duyệt; bản chụp trước khi ghi, `--revert` ([#2460](https://github.com/DOS/Rate/issues/2460)) và sửa đếm `place_details` ([#2511](https://github.com/DOS/Rate/issues/2511)) đã có trên `main`, Rate Services giữ bước apply.
  - Place Production (từ [#2533](https://github.com/DOS/Rate/issues/2533) và [#2534](https://github.com/DOS/Rate/issues/2534)): gộp 24 master place trùng (`plan-place-merges.ts` rồi `rekey-previous-slugs.ts --place-duplicates`) và sửa 24 place tỉnh `vn` cùng 6 place tên không có chữ Latin; chờ JOY duyệt từng bước.
  - [#2530](https://github.com/DOS/Rate/issues/2530): repair roll-up của 3 Item DJI (`refresh-item-rollups.ts --apply --expect 3`), do Rate Services chạy sau khi JOY duyệt.
  - [#2608](https://github.com/DOS/Rate/issues/2608) và [#2609](https://github.com/DOS/Rate/issues/2609): nguồn cho seed riêng của 16 bản nháp điện tử; 8 bản nháp không ghi dung lượng giữ riêng theo quyết định của JOY (xem mục 7.18).
  - [#2392](https://github.com/DOS/Rate/issues/2392): Hoàn tất sửa URL trích dẫn: kiểm đếm `SELECT` lại `rate.expert_citations` và quyết định có sửa thêm khoảng 73 dòng `chains` trong `rate.item_relations.source_url` hay không (phụ thuộc `DOS/Rate-Services#1462` về các chuỗi khách sạn trùng).
- **Hạ Tầng, Bảo Mật Web & Quyết Định Sản Phẩm:**
  - [#1348](https://github.com/DOS/Rate/issues/1348): CSP nonce cho trang ISR (kèm [#1311](https://github.com/DOS/Rate/issues/1311) chuyển `script-src` từ Report-Only sang enforce).
  - [#438](https://github.com/DOS/Rate/issues/438): Quyết định cấp biến môi trường Supabase cho Vercel Preview deployments.
  - [#392](https://github.com/DOS/Rate/issues/392): Quyết định sản phẩm cho giao diện Native Dark Theme.
  - [#191](https://github.com/DOS/Rate/issues/191): Enterprise policy để bật GitHub Secret Scanning + Push Protection.
  - [#1606](https://github.com/DOS/Rate/issues/1606): Kiểm tra read-only bảng observation trên Prod & phát hành bản Extension mới lên Chrome Web Store.
  - [#1625](https://github.com/DOS/Rate/issues/1625): Theo dõi lỗi upstream Next.js page-level `notFound()` empty error shell.
  - [#1306](https://github.com/DOS/Rate/issues/1306): Rate limit cấp DB cho review vote cache invalidation.
  - [#1544](https://github.com/DOS/Rate/issues/1544): Xác nhận đóng issue theo dõi Review Form v2 sau khi đã live trên Production.
  - [#2421](https://github.com/DOS/Rate/issues/2421): Cấp quyền đọc runtime log Vercel cho `metados/rate` (connector hiện trả `403`) để rà lỗi runtime Production sau promote 2026-12-03.

### 4.3. Backlog Đang Chạy Hiện Tại (2026-12-04)

- **Rate Core (`DOS/Rate`):**
  - Đã merge vào `dev` và promote lên Production (`PR #2125` -> `main` `4a416b06`): toàn bộ 32 ngành hàng (bao gồm `chains` & place location taxonomy `#2104`/`#2115`), tiêu chí v7/v8 động (`#2098`, `#2116`, `#2124`), extension & importer parity (`#2097`, `#2099`, `#2114`, `#2123`), Compare/Watchlist (`#2117`), và `ROADMAP.md` (`#2100`).
  - Đã xong sau đó: `#2126` (bộ lọc `province`, `district`, `sector` cho REST API và MCP), `#2380`, `#2385`, `#2428`, `#2435` / `#2439`, `#2390` / `#2396`, `#2436` (seed Wave 5), `#2442` (số và ngày `en`), `#2463`, `#2513`, `#2464`, `#2536`, `#2538`, `#2539`, `#2540`, `#2603` (đã lên `main`), `#2605` và `#2622` (đã vào `dev`).
  - Đang review hoặc chờ merge: `#2542` (tỉnh và tên place, `#2534`), `#2544` (độ mới của offer, `#2531`), `#2602` (key sữa công thức, `#2543`), `#2610` (kiểm tra vì sao bản nháp điện tử chưa publish, `#2607`).

Bảng điều phối trực tiếp: [Project #9](https://github.com/orgs/DOS/projects/9).

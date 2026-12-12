# `@repo/crawlers` - Engine Open-Core Của Rate Platform

Thư mục `apps/importer` chứa package **`@repo/crawlers`**, bộ não chuẩn hóa và chấm điểm công khai của Rate Platform. Engine này không tự đi cào dữ liệu. Nó nhận dữ liệu thô (tiêu đề, thông số, đánh giá, giá), chuẩn hóa, gộp trùng, làm giàu thông số bằng AI, phân tích đánh giá và ghi vào schema `rate` trên Supabase.

> **Ranh giới Open-Core:** Scraper chống phát hiện (Playwright Stealth), giải Captcha, xoay Proxy và Queue Worker nằm trong repo private `DOS/Rate-Services`. Không đưa code bypass anti-bot / captcha / proxy vào package này. `DOS/Rate-Services` dùng package này qua git submodule `vendor/rate` (pnpm workspace).

## Các Module (`src/shopee/`)

| File                    | Vai trò                                                                                                                                                                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `types.ts`              | Data contract cho sản phẩm, gian hàng và đánh giá.                                                                                                                                                                                                                          |
| `product-normalizer.ts` | `ProductNormalizer`, `detectCategorySlug`: bóc tách thương hiệu, dòng máy, RAM/ROM tiếng Việt, ngành hàng và `model_key`.                                                                                                                                                   |
| `entity-matcher.ts`     | `EntityMatcher`: gộp trùng 3 tầng (`model_key` -> `pg_trgm` -> AI Spec Enricher).                                                                                                                                                                                           |
| `ai-spec-enricher.ts`   | `AiSpecEnricher`: làm giàu 10 nhóm thông số (`@repo/shared-data` `ProductSpecificationsSchema`), hỗ trợ nhiều LLM.                                                                                                                                                          |
| `ai-review-analyzer.ts` | `AiReviewAnalyzer`: phân tích đánh giá 2 tầng (Heuristics + LLM), trọng số JReviews, điểm rủi ro gian hàng.                                                                                                                                                                 |
| `shopee-to-supabase.ts` | `ShopeeIngestionPipeline`: ghi master product, listing, giá và đánh giá vào schema `rate`.                                                                                                                                                                                  |
| `arena-spec-syncer.ts`  | `parseGsmArenaHtmlToSpecs`, `extractPhoneArenaTableSpecs`, `parseGsmArenaBrandCatalogHtml`, `parsePhoneArenaCatalogHtml`: parse HTML GSMArena / PhoneArena (trang đã tải sẵn) sang 10 nhóm thông số; `ArenaSpecSyncer.auditCatalogAgainstArenaRegistry` đối chiếu danh mục. |
| `flagship-seed-data.ts` | Dữ liệu tham chiếu thông số cho các thiết bị flagship.                                                                                                                                                                                                                      |

## Entry Point Của Package

Build bằng `tsc` ra `dist/` (ESM, kèm `.d.ts`). Chỉ các entry sau được export:

- `@repo/crawlers`: `types`, `product-normalizer`, `entity-matcher`, `ai-spec-enricher`, `ai-review-analyzer`, `shopee-to-supabase`.
- `@repo/crawlers/shopee/arena-spec-syncer`
- `@repo/crawlers/shopee/flagship-seed-data`

Các file test chạy ngay khi import (`test-*.ts`, `run-ingestion-test.ts`) không được export. `pnpm --filter @repo/crawlers test:dist` kiểm tra điều này trong CI.

## Lệnh

```bash
pnpm --filter @repo/shared-data build   # build trước, @repo/crawlers phụ thuộc vào nó
pnpm --filter @repo/crawlers build      # tsc -> dist/
pnpm --filter @repo/crawlers test       # open-core-intelligence + review analyzer
pnpm --filter @repo/crawlers test:dist  # smoke test entry point của dist/
pnpm --filter @repo/crawlers lint       # lỗi làm fail CI, cảnh báo thì không
```

Test AI Spec Enricher (mặc định chạy với mock server OpenAI-compatible cục bộ, không cần API key; `--backfill` và `--audit-only` đọc/ghi Supabase thật):

```bash
pnpm --filter @repo/crawlers exec tsx src/shopee/test-ai-enricher.ts
```

## Biến Môi Trường

Sao chép `.env.example` thành `.env`. Không commit file `.env`.

- **Supabase:** `SUPABASE_URL`, `SUPABASE_SECRET_KEY` (chỉ dùng phía server).
- **LLM:** `AI_PROVIDER` (`dos-ai`, `openai`, `gemini`, `deepseek`, `groq`, `openrouter`, `ollama`), `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, `AI_TIMEOUT_MS`. Nếu không đặt `AI_PROVIDER`, engine tự chọn theo key đang có, theo thứ tự `DOS_AI_API_KEY` / `DOS_AI_BASE_URL`, `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, nếu không có thì dùng `openai`. Mỗi provider đọc key riêng của nó trước, `AI_API_KEY` là fallback chung (riêng `openai` đọc `AI_API_KEY` trước `OPENAI_API_KEY`).

## Script Vận Hành

`Scripts/enqueue-shopee.ts` đưa URL sản phẩm Shopee vào hàng đợi `rate.crawl_jobs` qua RPC `rate.enqueue_crawl_job`. Worker trong `DOS/Rate-Services` sẽ xử lý các job này.

```bash
pnpm --filter @repo/crawlers exec tsx Scripts/enqueue-shopee.ts <url1> [url2 ...]
pnpm --filter @repo/crawlers exec tsx Scripts/enqueue-shopee.ts --file targets.txt
```

## Database

Schema `rate` dùng chung project Supabase `dos`. Migration chỉ được tạo và chạy qua CI của `DOS/DOS.Me` (`supabase/migrations/`). Không chạy DDL trực tiếp từ repo này.

## Publish rule: content, never stock or price (DOS/Rate#3487)

JOY, 2026-12-09: Rate is a review and directory site. A draft master publishes when its seed is
fully sourced (`flagship-seed-sourced-*`), it has an image and a category, and it has at least 1
crawled listing (`origin = 'crawl'`) as evidence that the product exists. The listing may be in any
stock state (`in_stock`, `out_of_stock`, `discontinued`) and have any price or none. Chain count,
offer count and price never gate publishing; they only change what the page displays.

- `src/shopee/publish-predicate.ts` (`evaluateElectronicsDraftPublish`): a sourced seed, a category,
  an image and at least `MIN_PUBLISH_LISTINGS` (1) crawl listing that names its chain or platform.
  Blockers: `seed_not_sourced`, `no_crawled_listing`, `no_category`, `no_image` (DOS/Rate#3573).
  The caller passes `master.category_id`, `master.images`, `master.thumbnail` and the listings'
  `images`. It should also pass `publishedCategoryIds`: when given, the category must be one of
  them, and `null` or a non-array blocks (production callers must pass it; the audit does not).
  An image is a non-empty http(s) URL (no credentials, no control characters); a crawled listing's
  `images` count as one the master can take. A caller that omits these fields is blocked
  (`no_category` / `no_image`): select `category_id, images, thumbnail` on the master and `images`
  on the listings. `categoryPriceFloor` is accepted for older callers and ignored.
  `audit-electronics-drafts` reports a missing category as `no_category`.
- `src/shopee/jobs/audit-duplicates.ts` (`pnpm audit:duplicates`, DOS/Rate#3641): read-only report of
  published masters that share a strong source id (Overture, OSM, Mytour, Pasgo or Google place id
  for places; GTIN for products; the official site host for organisations). Each group has a
  survivor (the #2974 rule), a verdict (`clear_cut`, `has_content`, `not_provably_same`) and, for
  places, `copy=survivor` pairs for `place-merges-apply`; it also counts expert citations on
  archived masters. Formats: `--format markdown|json|pairs`. Exit 0 whatever it finds. The report
  says how many masters carry each id kind, so a kind with no data is not read as "clean".
- `src/shopee/jobs/audit-listing-categories.ts` (`pnpm audit:listing-categories`, DOS/Rate#3658):
  read-only report of listings whose category differs from their master's (a camera listed under
  smartphones), by category pair, with the listing ids and the fix. Formats:
  `--format markdown|json|ids`. Exit 0 whatever it finds. Since #3658 the ingest also stores a
  listing under the category of the master it links to.
- `src/shopee/jobs/audit-variant-mix.ts` (`pnpm audit:variant-mix`, DOS/Rate#3670): read-only
  report of masters whose linked listings, keyed again from their titles with today's
  normalizer, land on 2 or more distinct keys (mixed RAM, storage, size or Wi-Fi/LTE, the #3608
  case). Per master: the keys with their listing counts, the dimension that differs and a
  `pnpm run split:listings --from <key> --moves ...` dry-run line. Options: `--format markdown|json|moves`,
  `--status published|all` (default published), `--category <slug>`. A listing that states no
  variant (unkeyed, or storage `unknown`) never forms a group or a move, and a listing pinned by
  hand (`variant_source = manual`) is left out too, so a master whose listings all key to an
  unknown variant (most TVs and monitors) is never reported. Exit 0 whatever it finds.
- `src/shopee/jobs/publish-masters.ts --crawled`: at least 1 `origin = 'crawl'` listing in the
  expected currency, any stock state or price.
- No job may set a published master or Item to `draft` or `archived` because of stock, offers or
  price. `src/shopee/__tests__/master-status-stock-price-guard.test.ts` enforces it; see
  `AGENTS.md` rule 0.9.

## Guarded jobs: pin the approved set with `--only` (DOS/Rate#3558)

Every guarded job (dry run by default, `--apply --expect <n>`) takes `--only`, so the set JOY
approved is the set that is written, even if more rows qualify between the dry run and the apply.

1. RS runs the dry run. It prints the plan and a line `To pin this plan: --only a,b,c` (the
   `strip-locale-url-prefix` job prints it as `to pin this plan: --only ...`).
2. RS shows JOY that key list (and the count) and asks for approval.
3. RS applies with exactly that list: `... --only <list> --apply --expect <n>`. The apply plans
   only those rows, so a row that appeared since the dry run is not touched. A key that no longer
   exists fails the run before any write (`--only names no ...`); nothing is skipped silently.
   (`publish-masters --crawled` reports an unknown key as blocked in a dry run and fails the apply.)
   A key that exists but is no longer in the plan is not an error: `--expect` catches the changed count.

| Job                                                               | `--only` takes                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------- |
| `backfill-custom-fields`, `publish-masters`, `repair-dead-images` | `model_key`                                             |
| `set-names-from-seeds`                                            | `model_key` (the same list as `--keys`)                 |
| `rewrite-cellphones-image-path`                                   | `<table>:<id>` (`master_products`, `items`, `products`) |
| `strip-locale-url-prefix`                                         | `<table>:<id>` (`expert_citations`, `item_relations`)   |

The last two rewrite rows that have no `model_key` of their own, so each row is named
`<table>:<id>`, exactly as the dry run prints it. `--only` does not go with `--revert`.

A pin line longer than 65,536 characters (about 1,300 `<table>:<id>` rows) is refused by the argument
guard, so nothing is written; run the job in smaller batches (one `--only` list per approval).
Masters with no `model_key` cannot be pinned and are left out of the pin line.

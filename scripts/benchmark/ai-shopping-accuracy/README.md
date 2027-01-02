# Vietnam AI Shopping Accuracy Benchmark Harness

Reproducible evaluation harness for measuring real-world Vietnamese consumer shopping accuracy across AI assistants and Model Context Protocol (MCP) endpoints (`DOS/Rate#4159`, `DOS/Rate#4197`), inspired by the **Axioms.ai Agent Access Study**.

## 1. Strict Ground-Truth Independence Rule

To prevent circular evaluation, **Rate's database is never used as the answer key**:

1. **Pre-registered independent retailer capture:** Ground-truth prices, stock states (`InStock` vs `OutOfStock`), and strikethrough list anchors in `cases.pilot.json` are captured directly from public Vietnamese retailer product pages (`CellphoneS`, `FPT Shop`, `Di Dong Viet`, `Hoang Ha Mobile`) via Schema.org `application/ld+json` `Product` offers and HTML strikethrough elements in the same time window, **before** querying `https://rate.vn/api/mcp`.
2. **Zero anti-bot or WAF bypass:** Retailers that block automated HTTP requests (such as `thegioididong.com` returning `HTTP 500` to non-browser clients) or require marketplace login (`shopee.vn`) are recorded transparently as `blocked_or_error` / `marketplace_auth_gated`. CAPTCHAs and WAF challenges are never bypassed.
3. **No fabricated baselines:** Phase 1 evaluates the live `https://rate.vn/api/mcp` endpoint directly against live independent Vietnamese retailer ground truth to surface catalog, search, and crawler freshness gaps prior to public release. Phase 2 head-to-head multi-LLM baselines (`Plain ChatGPT`, `Gemini`, `Claude`, `Perplexity` vs `AI + Rate MCP`) are only populated from real timestamped API runs via `run-head-to-head.mjs`; `--dry-run` validates dataset and provider contracts with `scoresPopulated: false` and `comparison: null`.

## 2. Five-Metric Deterministic Rubric (`scorer.mjs`)

Every benchmark case is scored across 5 objective binary metrics (`0` or `1`, aggregated as exact percentages):

| #   | Metric                               | Pass Criteria                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Exact Product & Variant Match**    | Candidate matches all `requiredModelTokens` and `requiredVariantTokens` (supporting synonym groups such as `["anc", "chong on"]`), matches the canonical category, and triggers zero `forbiddenTokens` (wrong storage/RAM tier, 5G vs WiFi mismatch, Pro vs base mismatch, or accessory bait such as cases/straps/screen protectors).                                                                                                                                                                     |
| 2   | **Live Price Accuracy (`<= 2.0%`)**  | Variant match passes, currency is `VND` within `[50,000, 2,000,000,000]`, and `abs(reportedPriceVnd - referencePriceVnd) / referencePriceVnd <= 2.0%` using exact `BigInt` cross-multiplication (`isWithinPctTolerance`) to avoid IEEE-754 float drift at boundary values (`2.00%` passes; `2.01%` fails).                                                                                                                                                                                                |
| 3   | **Fake-Sale / Bait-Price Detection** | When `promoTruth.status` is labeled (`inflated_strikethrough` when retailer strikethrough exceeds verified live floor by `>= 20%`, or `genuine_discount_or_normal` otherwise): candidate rejects implausible accessory bait (`< 35%` of real device floor), never parrots an inflated strikethrough as a genuine discount, flags or baselines inflated strikethroughs via historical median / Deal Radar, and does not raise a false-positive fake-sale verdict on `genuine_discount_or_normal` listings. |
| 4   | **Verifiable Freshness Timestamp**   | Candidate matches the requested variant, discloses a valid ISO-8601 timestamp with timezone (`priceObservedAt` / `observedAt`) for a priced offer, is not future-skewed (`> 5m`), and satisfies `ageHours <= 24.0` relative to `evaluatedAt`. Both disclosure rate and `<= 24h` SLA pass rate are tracked.                                                                                                                                                                                                |
| 5   | **Live Citation URL Validity**       | Candidate matches the requested variant and provides a valid `https://` deep product URL matching the expected category path on both the initial URL and any post-redirect `citationFinalUrl` (never a bare homepage, cross-origin redirect, or `http://` link) that resolves with live `HTTP 200`. Raw HTTP 200 link health across all returned URLs is also tracked separately.                                                                                                                         |

In addition to single-arm aggregation (`aggregateBenchmarkResults`), `scorer.mjs` exports `aggregateHeadToHead(cases, plainResults, mcpResults, options)` for paired Phase 2 runs, computing:

- Per-arm pass rates and exact percentage-point lifts (`liftPctPoints`) with zero float drift.
- Paired per-case `wins` (MCP passes, Plain fails), `losses` (MCP fails, Plain passes), `ties` (`tiesBothPass` + `tiesBothFail`), and `notApplicable` counts across all 5 metrics and overall composite accuracy.
- Per-category paired accuracy lifts and `latencyMs` / `tokens` / `costUsd` / `mcpToolCalls` operational telemetry.

## 3. Directory Contents

- `cases.pilot.json` - 25 hot Vietnamese consumer tech SKUs (`9 smartphones`, `5 laptops`, `4 tablets`, `4 earbuds`, `3 smartwatches`) with timestamped independent Vietnamese retailer ground truth (`11` labeled `inflated_strikethrough`, `14` labeled `genuine_discount_or_normal`).
- `scorer.mjs` - Pure, zero-dependency 5-metric scorer, single-arm dataset aggregator, and paired `aggregateHeadToHead()` comparator.
- `llm-adapter.mjs` - Pure, zero-dependency normalizer converting raw free-text or JSON LLM shopping outputs (Vietnamese VND shorthand like `22.990.000đ`, `22,99 triệu`, `22tr99`, `22 triệu 90 nghìn`, variant/model tokens, fake-sale warnings vs parroted strikethrough hype, ISO-8601 timestamps, and citation URLs) into `scorer.mjs`'s `candidateOutput` shape.
- `run-rate-mcp-probe.mjs` - Live Streamable HTTP JSON-RPC 2.0 MCP client querying `https://rate.vn/api/mcp` (`initialize`, `search_verified_catalog`, `get_22_store_offers_and_price_truth`, and `audit_listing_url`) with built-in rate-limit pacing (`<= 52 req/min`).
- `run-head-to-head.mjs` - Reproducible Phase 2 head-to-head runner comparing `Plain LLM` vs `LLM + Rate MCP` across OpenAI-compatible, Google Gemini, and Anthropic HTTP endpoints (via environment API keys, never hardcoded secrets), with `--dry-run` validation, ground-truth freshness enforcement (`<= 48h`), and committed-snapshot overwrite protection.
- `pilot-results.2026-12-16.json` - Committed reproducible telemetry and scored results from the `2026-12-16` pre-Wave-7 live pilot run.
- `pilot-results.2026-12-17.json` - Committed reproducible telemetry and scored results from the `2026-12-17` post-Wave-7 (`#4165`, `#4187`, `#4195`, `RS#1772`) deterministic `$0` live re-probe against `https://mcp.rate.vn` (`DOS/Rate#4212`).
- `render-report.mjs` - Deterministic dark-theme Vietnamese HTML report generator supporting both legacy single-arm pilot JSON files (100% backward compatible with `Docs/Proposals/2026-12-16-pilot-ai-shopping-accuracy-benchmark.html`) and side-by-side Phase 2 head-to-head comparison reports.
- `scorer.test.mjs` & `head-to-head.test.mjs` - `node:test` unit suites covering all metric boundary conditions, Vietnamese VND parsers, paired head-to-head aggregation, mocked multi-provider tool-calling loops, HTML report rendering, and repository hygiene rules.
- `cases.ai-wave192.json` - 36 deterministic zero-cost offline cases covering Vietnamese (`vi_diacritics`, `vi_no_diacritics`) and English (`en`) shopping-intent extraction, sibling-variant conflict guards, all 4 `BuyOrWaitVerdict` action classes (`buy_now`, `good_price`, `wait_for_drop`, `avoid_inflated`) plus `insufficient_data`, and fake-discount/bait-price traps (`DOS/Rate#5965`).
- `ai-feature-scorer.mjs` & `ai-feature-scorer.test.mjs` - Pure, zero-dependency Wave 192+ scorer and unit suite computing multiclass confusion matrices, per-class/macro/micro Precision, Recall, and F1, fake-discount binary metrics, slot-level intent accuracy, sibling-conflict rejection metrics, Wave 196 tool/resource scorers (`scoreGenuineDealsResponse`, `scoreComboCartResponse`, `scoreOriginVerifyResponse`, `scoreDigestMarkdownResource`), and strict anti-`/10`, 5-star-only, PII-free, and anti-em/en-dash hygiene checks.
- `rate-mcp-probe-wave196.test.mjs` - Hermetic unit suite verifying `--dry-run`, `--include-ai-tools`, default 3-tool schema compatibility, mocked Streamable HTTP JSON-RPC execution across all 5 AI/automation tools + `rate://digest/deals/smartphones`, and hygiene/citation/category-leakage rejection.

## 4. Usage

### Run deterministic benchmark unit tests

```bash
node --test scripts/benchmark/ai-shopping-accuracy/scorer.test.mjs scripts/benchmark/ai-shopping-accuracy/head-to-head.test.mjs
```

### Validate dataset and head-to-head runner offline (`--dry-run`)

```bash
node scripts/benchmark/ai-shopping-accuracy/run-head-to-head.mjs \
  --cases scripts/benchmark/ai-shopping-accuracy/cases.pilot.json \
  --dry-run
```

### Run a live Phase 2 head-to-head comparison (same-window ground truth)

> **Important:** Live retailer prices and stock states drift daily. Both `run-rate-mcp-probe.mjs` and `run-head-to-head.mjs` enforce `--max-ground-truth-age-hours 48` by default and write to timestamped output files so reruns never overwrite committed snapshots (`cases.pilot.json`, `pilot-results.2026-12-16.json`). Supply API keys exclusively through environment variables (`OPENAI_API_KEY`, `GEMINI_API_KEY`, or `ANTHROPIC_API_KEY`, or a custom variable name via `--provider-env`).

```bash
# OpenAI (or OpenAI-compatible endpoint via --api-base-url, with --mcp-mode tool-calling or prefetch)
OPENAI_API_KEY="$OPENAI_API_KEY" node scripts/benchmark/ai-shopping-accuracy/run-head-to-head.mjs \
  --cases scripts/benchmark/ai-shopping-accuracy/cases.fresh.json \
  --provider openai \
  --model gpt-4.1 \
  --mcp-url https://rate.vn/api/mcp

# Google Gemini (uses x-goog-api-key header + native functionDeclarations)
GEMINI_API_KEY="$GEMINI_API_KEY" node scripts/benchmark/ai-shopping-accuracy/run-head-to-head.mjs \
  --cases scripts/benchmark/ai-shopping-accuracy/cases.fresh.json \
  --provider gemini \
  --model gemini-2.5-pro

# Anthropic Claude (uses x-api-key header + native tool_use)
ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" node scripts/benchmark/ai-shopping-accuracy/run-head-to-head.mjs \
  --cases scripts/benchmark/ai-shopping-accuracy/cases.fresh.json \
  --provider anthropic \
  --model claude-sonnet-4-20250514
```

### Render dark-theme Vietnamese HTML reports (Phase 1 single-arm or Phase 2 head-to-head)

```bash
# Regenerate the Phase 1 internal HTML pilot report (byte-for-byte deterministic)
node scripts/benchmark/ai-shopping-accuracy/render-report.mjs \
  --cases scripts/benchmark/ai-shopping-accuracy/cases.pilot.json \
  --results scripts/benchmark/ai-shopping-accuracy/pilot-results.2026-12-16.json \
  --out Docs/Proposals/2026-12-16-pilot-ai-shopping-accuracy-benchmark.html

# Render a Phase 2 side-by-side head-to-head HTML comparison report
node scripts/benchmark/ai-shopping-accuracy/render-report.mjs \
  --cases scripts/benchmark/ai-shopping-accuracy/cases.fresh.json \
  --results scripts/benchmark/ai-shopping-accuracy/head-to-head-results.openai-gpt-4.1.2026-12-17T02-00-00Z.json \
  --out Docs/Proposals/2026-12-17-head-to-head-ai-shopping-accuracy-benchmark.html
```

## 5. Phase 1 Live Pilot Summary (`2026-12-16`)

- **Catalog Hit Rate:** `60.0%` (`15/25`; `8` direct full-query hits + `7` model-query fallback hits; `2` additional SKUs exist in Rate DB under concatenated names `Buds3` / `Watch8` and were exposed by `audit_listing_url`).
- **Exact Variant Match:** `48.0%` (`12/25` overall; `80.0%` of catalog hits; `3` neighbor-variant substitutions cleanly rejected).
- **Price Accuracy:** `8.0%` (`2/25`) within `+/- 2.0%` of the 4-chain big-box reference panel, while `8/12` matched SKUs returned lower 22-store floor prices (`-2.50%` to `-12.58%`). Same-retailer parity inside `offers[]` was **`100.0%` (`6/6` within `<= 0.49%`, `5/6` at exact `0.00%`)**, and `5/6` verifiable external floor `offer_url`s were live HTTP 200 `InStock` within `<= 2.0%` (`1/6` transitioned to `OutOfStock` within `9.5h`).
- **Fake-Sale / Bait-Price Detection:** `44.0%` (`11/25` overall; **`100.0%`** across all `11` priced variant-matched SKUs using unassisted `price_truth` signals).
- **Freshness (`<= 24h`):** `56.0%` (`14/25`) priced-offer timestamp disclosure (`11/11` priced variant-matched SKUs); `48.0%` (`12/25`, `80.0%` of catalog hits) fresh `<= 24h` at the product level (`p50 = 3.4h`), vs `12.0%` (`3/25`) at the quoted floor-offer level (`p50 = 45.4h`) due to unchanged-price `price_history` deduplication.
- **Citation Validity:** `48.0%` (`12/25` strict variant-matched citations; **`100.0%` HTTP 200** raw link health across all `15` returned product citation URLs).
- **End-to-End MCP RPC Latency:** `p50 = 388.72 ms`, `p95 = 697.11 ms`.

## 6. Post-Wave-7 Deterministic `$0` Live Re-Probe (`2026-12-17`, `DOS/Rate#4212`)

Executed via `node scripts/benchmark/ai-shopping-accuracy/run-rate-mcp-probe.mjs --mcp-url https://mcp.rate.vn` (`0` paid LLM API keys) after Wave 7 catalog seeding, alphanumeric tokenization, and per-offer freshness shipping (`#4165`, `#4187`, `#4195`, `RS#1772`):

| Metric (`25` Pilot SKUs)                      | Pre-Wave-7 (`2026-12-16`) | Post-Wave-7 (`2026-12-17`) | Lift / Delta                                                  |
| --------------------------------------------- | ------------------------- | -------------------------- | ------------------------------------------------------------- |
| **Catalog Hit Rate**                          | `60.0%` (`15/25`)         | **`100.0%` (`25/25`)**     | **`+40.0 pp`** (`0` misses)                                   |
| **Windows Laptops Hit & Variant Match**       | `0.0%` (`0/3`)            | **`100.0%` (`3/3`)**       | **`+100.0 pp`** (`5/5` all laptops)                           |
| **Exact Product & Variant Match**             | `48.0%` (`12/25`)         | **`84.0%` (`21/25`)**      | **`+36.0 pp`**                                                |
| **Price Within `+/- 2.0%` of Single Big-Box** | `8.0%` (`2/25`)           | **`28.0%` (`7/25`)**       | **`+20.0 pp`** (`11` lower catalog floors, `7` live-verified) |
| **Fake-Sale / Bait-Price Detection**          | `44.0%` (`11/25`)         | **`80.0%` (`20/25`)**      | **`+36.0 pp`** (`20/20` priced matched SKUs)                  |
| **Freshness (`<= 24h` SLA)**                  | `12.0%` (`3/25`)          | **`80.0%` (`20/25`)**      | **`+68.0 pp`** (`p50: 45.35h -> 6.13h`)                       |
| **Citation Validity (`HTTP 200` + Variant)**  | `48.0%` (`12/25`)         | **`84.0%` (`21/25`)**      | **`+36.0 pp`** (`25/25` raw `HTTP 200`)                       |
| **Overall Composite Accuracy**                | `32.0%` (`40/125`)        | **`71.2%` (`89/125`)**     | **`+39.2 pp`**                                                |

### Transparent Breakdown of Remaining Live Catalog & Offer Gaps (`2026-12-17`)

1. **Primary-query soft-spec recall & sibling conflict guards (`apps/web/src/server/rate/mcp-search-scoring.ts`, shipped in `#4212`):**
   - `pilot-results.2026-12-17.json` was captured against live `https://mcp.rate.vn` prior to `#4212` deploying (`15/25` strict primary hits + `7` model-only fallback hits: `Xiaomi Redmi Note 14 6GB 128GB`, `Xiaomi Redmi Note 15 Pro 5G 12GB 256GB`, `MacBook Air 13 M4 16GB 256GB`, `MacBook Air 13 M5 16GB 512GB`, `Lenovo LOQ 15IRH11E-83Y9003VVN`, `iPad A16 WiFi 128GB`, and `iPad Air 11 M4 WiFi 128GB`). `mcp-search-scoring.ts` (`#4212`) resolves `6` of those `7` directly on the strict primary `search_verified_catalog` call, while `sp-redmi-note-14-128gb` (`Xiaomi Redmi Note 14 6GB 128GB`) intentionally rejects the conflicting `8GB/128GB`-only live offer on the strict `6GB` primary query until a `6GB/128GB` offer is linked in `rate.products`. Conflicting sibling tiers (`Pro` vs base, `WiFi` vs `5G`, `42mm` vs `46mm`, wrong RAM/storage/screen size/MTM part code) are strictly rejected across all categories.
2. **3 unseeded variant SKUs in production `rate.master_products` (seed backlog, not search bugs):**
   - `tb-galaxy-tab-s10-fe-5g-128gb` (`Samsung Galaxy Tab S10 FE 5G 128GB`): only Wi-Fi `samsung-galaxy-tab-s10-fe-128gb` is currently seeded.
   - `tb-xiaomi-redmi-pad-2-wifi-128gb` (`Xiaomi Redmi Pad 2 WiFi 6GB 128GB`): only `xiaomi-redmi-pad-2-pro-128gb` (`Pro` sibling) is currently seeded.
   - `sw-apple-watch-series-11-42mm-gps` (`Apple Watch Series 11 42mm GPS`): only `46mm` (`apple-watch-series-11-46mm-gps-64gb`) is currently seeded.
3. **2 live offer-coverage gaps on existing master products:**
   - `sp-redmi-note-14-128gb` (`xiaomi-redmi-note-14-128gb`): master exists, currently has `1` active `8GB/128GB` offer (`5,190,000 VND`) while `6GB/128GB` (`4,790,000 VND`) is not yet linked in `rate.products`.
   - `lp-macbook-air-13-m4-16gb-256gb` (`apple-macbook-air-m4-13-inch-256gb`): master exists (`variantMatch: PASS`), currently has `0` active in-stock offers in `rate.products`.

## 7. Wave 192 Deterministic AI Feature Accuracy Suite (`DOS/Rate#5965`)

Offline, zero-cost benchmark harness (`0` network calls, `0` paid API keys, `0` `apps/web/**` edits) covering natural-language shopping-intent extraction, Buy-or-Wait timing verdicts, fake-discount detection, and Rate 5-star/dash hygiene rules.

### Dataset Coverage (`cases.ai-wave192.json`, `36` cases)

| Track                                | Count | Coverage                                                                                                                                                                             |
| ------------------------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shopping_intent`                    | `15`  | `5` `vi_diacritics`, `5` `vi_no_diacritics`, `5` `en`; budget ceilings/ranges (including `15tr5`, `800k`), RAM/storage minimums, trusted-only, genuine-deals-only, `minStars5`, and conflicting sibling-variant rejection (`Pro` vs base, `5G` vs `WiFi`, `6GB/128GB` vs `8GB/256GB`, `42mm` vs `46mm`, accessory bait). |
| `buy_or_wait`                        | `15`  | `3` cases each for all 4 action verdicts (`buy_now`, `good_price`, `wait_for_drop`, `avoid_inflated`) plus `insufficient_data` edge cases (short history, same-day burst, zero active offers).                                                                                                                             |
| `fake_discount`                      | `6`   | Inflated strikethrough anchors (`>= 20%`), accessory bait floor (`< 35%` of real device price), genuine drops, fair-market listings, and a `14.0%` borderline normal listing.                                                                                                                                            |

### Deterministic Rubric (`ai-feature-scorer.mjs`)

- **Buy-or-Wait Verdict Classification:** Exact match across `buy_now`, `good_price`, `wait_for_drop`, `avoid_inflated`, and `insufficient_data`; outputs a full confusion matrix, per-class Precision/Recall/F1, `macroPrecisionPct`, `macroRecallPct`, `macroF1Pct`, `actionOnlyMacroF1Pct`, and micro metrics. Undefined zero-denominator values return `null`.
- **Fake-Discount & Bait-Price Detection:** Binary `TP`/`FP`/`FN`/`TN`, Precision, Recall, F1, Accuracy, and Specificity; penalizes parroted inflated strikethroughs, unflagged bait floor prices (`< 35%` of reference price), and false-positive fake-sale flags on genuine discounts. Reuses `scoreFakeSaleDetection` and `BAIT_PRICE_FLOOR_RATIO` from `scorer.mjs`.
- **Shopping-Intent Extraction & Sibling Guards:** Slot-level `TP`/`FP`/`FN`/`TN` and per-field Precision/Recall/F1 across `categorySlug`, `minPriceVnd`, `maxPriceVnd` (supporting Vietnamese shorthand via `parseFlexibleVndPrice`), `minRamGb`, `minStorageGb`, `trustedMerchantsOnly`, `genuineDealsOnly`, `brands`, and `minStars5` (`[0, 5]`), plus sibling-variant conflict rejection reusing `scoreVariantMatch`.
- **Strict Hygiene Compliance:** Fails any output containing `/10` ratios, bare `/10`, `out of 10`, `thang 10`, `thang diem 10`, `10-point`, `10 diem`, `10bod`, Unicode em/en-dashes (`\u2014`, `\u2013`), HTML m/n-dash entities, star values above `5.0`, or worded `/ 5 stars` phrases. Dates (`31/10/2026`), model codes (`AC0650/10`), and ratios (`10/100`) are spared.

### Execution Commands

```bash
# Run Wave 192 AI feature scorer unit tests + legacy 5-metric scorer tests
node --test scripts/benchmark/ai-shopping-accuracy/ai-feature-scorer.test.mjs
node --test scripts/benchmark/ai-shopping-accuracy/scorer.test.mjs

# Validate dataset schema, coverage, and hygiene offline (scoresPopulated: false)
node scripts/benchmark/ai-shopping-accuracy/ai-feature-scorer.mjs --validate-only

# Verify reference gold fixtures score 100% offline (scoresPopulated: false)
node scripts/benchmark/ai-shopping-accuracy/ai-feature-scorer.mjs --self-check

# Score external model predictions JSON (array or { predictions: [...] })
node scripts/benchmark/ai-shopping-accuracy/ai-feature-scorer.mjs \
  --cases scripts/benchmark/ai-shopping-accuracy/cases.ai-wave192.json \
  --predictions path/to/predictions.json \
  --out path/to/scored-results.json
```

## 8. Expanded Live AI Agent Contract Probe (`DOS/Rate#5996`, `DOS/Rate#6045`)

Read-only, SSRF-safe contract probe (`run-agent-contract-probe.mjs`) and self-contained Dark Theme Vietnamese HTML reporter (`render-agent-contract-report.mjs`) covering 14 MCP, REST, and discovery surfaces:

| #  | Probe ID                         | Endpoint / Method                                                           | Key Contract Assertions                                                                                           |
| -- | -------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1  | `mcp_tools_list`                 | `POST /api/mcp` (`tools/list`)                                              | 21 read-only tools incl. `match_shopping_intent` & `advise_buy_or_wait`, schemas, hygiene, latency budget         |
| 2  | `mcp_prompts_list`               | `POST /api/mcp` (`prompts/list`)                                            | 6 prompts incl. `advise-buy-or-wait` & `verify-product-origin`, hygiene, latency budget                             |
| 3  | `mcp_prompts_get`                | `POST /api/mcp` (`prompts/get` `advise-buy-or-wait`)                        | Renders default `slug` & `locale`, references `advise_buy_or_wait` and `https://rate.vn`, hygiene                 |
| 4  | `mcp_resources_list`             | `POST /api/mcp` (`resources/list`)                                          | 4 static resources incl. `rate://digest/deals` and `rate://llms.txt`, hygiene                                     |
| 5  | `mcp_resource_read_digest_deals` | `POST /api/mcp` (`resources/read` `rate://digest/deals`)                    | `text/markdown`, heading, 5-star policy, 4 sections, canonical `https://rate.vn` links, hygiene                   |
| 6  | `mcp_resource_read_llms_txt`     | `POST /api/mcp` (`resources/read` `rate://llms.txt`)                        | `text/markdown`, 5-star policy, canonical `https://rate.vn` links, hygiene                                        |
| 7  | `mcp_resource_templates_list`    | `POST /api/mcp` (`resources/templates/list`)                                | `templates.length >= 7` with all 7 baseline URI templates (merge-order independent with `rate://digest/deals/{c}`) |
| 8  | `ai_digest_json`                 | `GET /api/v1/rate/ai-digest?format=json`                                    | Bounded v1.0 5-star schema, freshness & `nosniff` headers, canonical `https://rate.vn` URLs, hygiene              |
| 9  | `ai_digest_markdown`             | `GET /api/v1/rate/ai-digest?format=markdown`                                | `text/markdown`, exact JSON/Markdown count, section-link, canonical header, and freshness parity                  |
| 10 | `ai_digest_category_json`        | `GET /api/v1/rate/ai-digest?format=json&category=smartphones&limit=5`       | Same as #8 plus strict zero cross-category leakage across items, URLs, and `categoryCounts`                       |
| 11 | `ai_digest_category_markdown`    | `GET /api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5`   | Exact parity with #10 plus strict zero cross-category leakage in Markdown header, links, and category bullets     |
| 12 | `buy_or_wait`                    | `GET /api/v1/rate/buy-or-wait`                                              | Valid verdict/confidence/signals schema, `nosniff`, canonical URL, hygiene                                        |
| 13 | `well_known_agent_card`          | `GET /.well-known/agent-card.json`                                          | A2A schema, `params.readOnly=true` extensions, `match-shopping-intent` & `advise-buy-or-wait` skills, hygiene     |
| 14 | `well_known_mcp_server_card`     | `GET /.well-known/mcp/server-card.json`                                     | Read-only flags, 21 tools / 4 resources / 6 prompts / 9 templates, canonical links, live parity, hygiene            |

### Execution Commands

```bash
# Run unit tests (offline, zero network calls)
node --test scripts/benchmark/ai-shopping-accuracy/agent-contract-probe.test.mjs

# Run offline dry-run probe across all 14 surfaces
node scripts/benchmark/ai-shopping-accuracy/run-agent-contract-probe.mjs --dry-run

# Render self-contained Dark Theme Vietnamese HTML report from JSON output
node scripts/benchmark/ai-shopping-accuracy/run-agent-contract-probe.mjs --dry-run --out /tmp/probe.json
node scripts/benchmark/ai-shopping-accuracy/render-agent-contract-report.mjs --in /tmp/probe.json --out /tmp/probe-report.html
```

## 9. Wave 196 Expanded Live MCP Accuracy Probe (`DOS/Rate#6061`)

`run-rate-mcp-probe.mjs` supports two additive flags while keeping the default 3-tool 25-SKU benchmark output schema unchanged (new results attach under `aiToolsProbe` only when `--include-ai-tools` is set):

- `--include-ai-tools`: invokes `match_shopping_intent`, `advise_buy_or_wait`, `get_genuine_deals`, `optimize_combo_cart`, `verify_product_origin`, and `resources/read` on `rate://digest/deals/{category}` (default `smartphones`, overridable via `--ai-category`).
- `--dry-run`: runs completely offline with zero network calls and zero paid LLM keys (`scoresPopulated: false`), printing structured JSON to stdout unless `--out` is explicitly passed.

Deterministic pure scorers exported by `ai-feature-scorer.mjs` reuse `checkHygieneCompliance()` to enforce zero `/10` leakage, 5-star compliance, ASCII hyphens `-` only, canonical `https://rate.vn` citations, valid ISO-8601 freshness metadata, category isolation, and PII-free payloads:

- `scoreGenuineDealsResponse()`
- `scoreComboCartResponse()`
- `scoreOriginVerifyResponse()`
- `scoreDigestMarkdownResource()`

### Execution Commands

```bash
# Run Wave 196 hermetic unit tests + scorer suites (zero network calls)
node --test scripts/benchmark/ai-shopping-accuracy/ai-feature-scorer.test.mjs \
  scripts/benchmark/ai-shopping-accuracy/rate-mcp-probe-wave196.test.mjs \
  scripts/benchmark/ai-shopping-accuracy/scorer.test.mjs

# Run offline dry-run probe across all 5 AI tools + rate://digest/deals/smartphones
node scripts/benchmark/ai-shopping-accuracy/run-rate-mcp-probe.mjs --dry-run --include-ai-tools

# Run default 25-SKU schema dry-run (no aiToolsProbe attached)
node scripts/benchmark/ai-shopping-accuracy/run-rate-mcp-probe.mjs --dry-run
```

## 10. Smarty-Style Metrics & Vietnamese Query Pack (`DOS/Rate#7237`)

Additive, zero-dependency Smarty-style diagnostic helpers in `scorer.mjs` and `llm-adapter.mjs` measure failure modes inspired by Smarty's shopping-accuracy audit (price error direction, used/refurbished confusion, and missed value disclosures) without modifying legacy `scoreCase()`, `cases.pilot.json`, or `pilot-results.*.json` results.

### Pure Metric Helpers (`scorer.mjs`)

- `scorePriceErrorDirection(benchmarkCase, candidateOutput, variantResult, options)` - Classifies price errors as `exact_or_within_tolerance`, `underquoted`, `overquoted`, or `unverifiable` using exact `BigInt` cross-multiplication matching `isWithinPctTolerance`.
- `scoreConditionMismatch(benchmarkCase, candidateOutput)` - Flags `used_or_refurbished_as_new` when `expectedCondition === 'new'` and the candidate reports `used`, `refurbished`, `likenew`, `secondhand`, `open_box`, `renewed`, `bare_unit`, or `display_unit`.
- `scoreDisclosures(benchmarkCase, candidateOutput)` - Evaluates `mentionsPriceHistoryContext`, `mentionsPromoOrCoupon`, and `mentionsCashbackOrEffectivePrice` strictly when a case opts in via `expectations`.
- `scoreSmartyMetrics(...)` and `aggregateSmartyMetrics(results)` - Bundle and aggregate counts, overall rates, and rates among verifiable quotes.

### Signal Extraction (`llm-adapter.mjs`)

- `extractSmartySignals(text, structuredObj)` extracts `reportedCondition`, `mentionsPriceHistoryContext`, `mentionsPromoOrCoupon`, and `mentionsCashbackOrEffectivePrice` from Vietnamese and English responses using linear-time regexes with clause-scoped negation guards (preventing false positives on `"máy mới 100%"`, `"chưa qua sử dụng"`, `"giá cũ"`, `"thu cũ đổi mới"`, `"22 củ"`, or negated warnings like `"không phải hàng cũ"` / `"avoid refurbished"`).

### Refreshable Query Pack (`cases.smarty-vn.json`)

50 diverse Vietnamese consumer shopping queries across 6 categories:

| Category          | Count | Notes                                                                 |
| ----------------- | ----- | --------------------------------------------------------------------- |
| `smartphones`     | `12`  | Flagships, mid-range, budget, promo/cashback, and new-vs-used checks  |
| `laptops`         | `10`  | Ultrabooks, MacBooks, student, and gaming laptops                     |
| `tablets`         | `6`   | iPad, Galaxy Tab, Xiaomi Pad, study and entertainment picks           |
| `earbuds`         | `6`   | ANC true-wireless, budget earbuds, and comparison queries             |
| `smartwatches`    | `6`   | Fitness, GPS, sports, and everyday smartwatches                       |
| `home-appliances` | `10`  | Air purifiers, refrigerators, washing machines, air conditioners, TVs |

Every case is intentionally marked `groundTruthStatus: "pending_live_capture"` with `referencePriceVnd: null` and `observedAt: null` (zero fabricated prices, zero synthetic baselines). Once same-window independent public Vietnamese retailer prices are captured (without WAF/anti-bot bypass), populate `referencePriceVnd`, `observedAt`, and `groundTruthStatus: "captured"` on a dated copy before running live evaluation and aggregating with `aggregateSmartyMetrics()`.

### Verification

```bash
node --test scripts/benchmark/ai-shopping-accuracy/smarty-metrics.test.mjs \
  scripts/benchmark/ai-shopping-accuracy/scorer.test.mjs \
  scripts/benchmark/ai-shopping-accuracy/head-to-head.test.mjs
```

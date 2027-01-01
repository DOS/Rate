<div align="center">
  <a href="https://rate.vn">
    <img
      src="./apps/web/public/img/rate-logo-512.png"
      alt="Rate.vn logo"
      width="72"
      height="72"
    />
  </a>

  <h1>Rate.vn</h1>

  <p>
    <strong>
      Open-core consumer intelligence, price truth, and anti-scam review
      platform for Vietnam.
    </strong>
  </p>

  <p>
    <a href="https://rate.vn">Live App</a> ·
    <a href="https://api.rate.vn/v1/openapi.json">REST API</a> ·
    <a href="https://rate.vn/mcp">MCP Server</a> ·
    <a href="./server.json">MCP Registry Manifest</a> ·
    <a href="./Docs/Resources/ROADMAP.md">Roadmap</a> ·
    <a href="./Docs/Resources/CHANGELOG.md">Changelog</a> ·
    <a href="./Docs/Resources/design-system/README.md">Design System</a> ·
    <a href="./SECURITY.md">Security</a>
  </p>

  <p>
    <a href="https://github.com/DOS/Rate/actions/workflows/ci.yml">
      <img
        src="https://img.shields.io/github/actions/workflow/status/DOS/Rate/ci.yml?branch=dev&style=flat-square&label=CI"
        alt="CI Status"
      />
    </a>
    <img
      src="https://img.shields.io/badge/Next.js-16.4-000000?style=flat-square&logo=nextdotjs&logoColor=white"
      alt="Next.js 16.4"
    />
    <img
      src="https://img.shields.io/badge/TypeScript-7.0-3178C6?style=flat-square&logo=typescript&logoColor=white"
      alt="TypeScript 7.0"
    />
    <img
      src="https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white"
      alt="Tailwind CSS v4"
    />
    <img
      src="https://img.shields.io/badge/Lighthouse-100-00C853?style=flat-square&logo=lighthouse&logoColor=white"
      alt="Lighthouse 100"
    />
    <img
      src="https://img.shields.io/badge/MCP-21_Tools-FF2E29?style=flat-square"
      alt="MCP 21 Tools"
    />
    <img
      src="https://img.shields.io/badge/OpenAPI-3.1-6BA539?style=flat-square&logo=openapiinitiative&logoColor=white"
      alt="OpenAPI 3.1"
    />
  </p>

  <br />

  <picture>
    <source
      media="(prefers-color-scheme: dark)"
      srcset="./Docs/assets/readme/home-dark.png"
    />
    <source
      media="(prefers-color-scheme: light)"
      srcset="./Docs/assets/readme/home-light.png"
    />
    <img
      alt="Rate.vn homepage showing real prices, seller trust scores, and live consumer metrics"
      src="./Docs/assets/readme/home-dark.png"
      width="100%"
    />
  </picture>
</div>

---

## Why Rate.vn

Shoppers in Vietnam face fragmented specs, inflated strikethrough discounts, and astroturfed reviews across dozens of marketplaces and retail chains. Rate.vn brings transparent consumer intelligence into a public Open-Core monorepo (live in Production on `main` `8c0c6796`, December 18, 2026).

- **Strict 5-Star Rating Standard:** Every user-facing rating across products, services, and places is always rendered on a unified 5-star scale (`★`), with verified Buyer ratings shown before Expert ratings, formula-computed automated benchmarks separated from editorial reviews (`/methodology#automated-benchmark`), and automated CI guards (`rating-stars-guard.test.ts`, `e2e/rating-stars-only.spec.ts`).
- **AI Review Anti-Seeding Filter:** Separates genuine buyer reviews from coin-farming, spam, and promotional astroturfing via the 6-axis Review Trust Model v2, Bayesian shrinkage, transparent source-quality breakdowns, and AI pros/cons synthesis.
- **Deal Radar & Shopping Intent Watch (`/deals`, `/watchlist`):** Tracks historical prices across 22 Vietnamese official retailers and marketplaces to expose below-median bargains and inflated strikethrough traps, paired with natural-language Shopping Intent Watch (Phase 1 0-token deterministic matching, Phase 2 background batch checks, new-deal diff alerts, and 1-click watchlist promotion, plus Phase 3 inline Save-as-Watch in the Rate AI sidebar with zero-401 guest `/watchlist` handoff).
- **100% Sourced Electronics Catalog & 38 Categories:** Covers 38 canonical categories across 4 entity types (`product`, `service`, `place`, `organization`) in `vi`, `en`, and `cs`, backed by provenance-verified electronics seeds (`seed_not_sourced` electronics = `0`).
- **Ask Rate AI & AI-Native Protocols:** Built-in DOS Claw push right-sidebar shopping assistant (`Cmd+J` / `Ctrl+J`) with durable PostgreSQL daily/global quotas, partitioned guest sub-caps, 1-tap Watch/Compare citation actions, and inline Save-as-Watch intent capture, alongside the live Streamable HTTP MCP Server (`https://mcp.rate.vn`, `v1.1.1`, 21 read-only tools + 9 dynamic Markdown resource templates + 6 workflow prompts, Official MCP Registry [`server.json`](./server.json), and SEP-1649 `/.well-known/mcp/server-card.json`), OpenAPI 3.1 REST API (`https://api.rate.vn`), and Chrome Browser Extension MV3.
- **Modern Web UI/UX (Waves A-F):** Site-wide enforced Content-Security-Policy, zero Bootstrap or `react-icons`, `Cmd+K` Top-Layer `<dialog>` search palette, React 19.3 `<ViewTransition>` morphing, `useOptimistic` watch/compare toggles, sticky PDP jump bar & mobile quick dock, native Top-Layer Popover `InfoTip`, native `<dialog>` filter sheets on category and `/deals` pages, elevated sticky compare headers on `/compare` and `/compare/[versus]`, scroll-snap and 44px touch ergonomics across `/leaderboard`, `/businesses`, and `/categories`, and WAI-ARIA review composer and trust polish.

---

## Product Tour

<table>
  <tr>
    <td width="50%" valign="top">
      <img
        src="./Docs/assets/readme/product-truth-card.png"
        alt="Rate.vn Product Truth Card with 5-star buyer-first and expert ratings, variant pricing, and cheapest verified sellers"
        width="100%"
      />
      <p align="center">
        <strong>Product Truth Card</strong><br />
        5-star Buyer-first and Expert ratings, storage/color variants, sticky
        jump bar &amp; mobile quick dock, and cheapest verified sellers.
      </p>
    </td>
    <td width="50%" valign="top">
      <img
        src="./Docs/assets/readme/reviews-ai-authenticity.png"
        alt="Rate.vn AI Review Authenticity breakdown showing genuine reviews, coin-spam filter, confidence meter, and buyer pros"
        width="100%"
      />
      <p align="center">
        <strong>AI Review Authenticity</strong><br />
        6-axis Review Trust Model v2 separating genuine buyer feedback from
        coin-spam and astroturfing with confidence meters and AI summaries.
      </p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img
        src="./Docs/assets/readme/deals-discovery.png"
        alt="Rate.vn Verified Deal Discovery comparing real prices across 22 official stores with inflated list-price alerts"
        width="100%"
      />
      <p align="center">
        <strong>Deal Radar &amp; Filter Sheet</strong><br />
        Below-median real bargains and inflated list-price alerts across 22
        official Vietnamese stores, paired with native modal filter sheets.
      </p>
    </td>
    <td width="50%" valign="top">
      <img
        src="./Docs/assets/readme/ask-rate-ai-sidebar.png"
        alt="Rate.vn Ask Rate AI DOS Claw push right-sidebar assistant summarizing 5-star buyer and expert ratings, real-price checks, and buyer pros"
        width="100%"
      />
      <p align="center">
        <strong>Ask Rate AI (DOS Claw Push Sidebar, <code>Cmd+J</code>)</strong><br />
        Context-aware shopping assistant grounded in live 5-star ratings,
        historical floor prices, anti-seeding signals, and 1-tap Watch/Compare
        citation actions.
      </p>
    </td>
  </tr>
</table>

---

## 10-Second Quickstart for AI Agents & Developers

### Connect via MCP (`https://mcp.rate.vn`)

Rate.vn exposes a public, zero-auth, read-only **Streamable HTTP** Model Context Protocol server (`v1.1.1`) at **`https://mcp.rate.vn`** (compatibility alias: `https://rate.vn/api/mcp`) with **21 read-only tools**, **9 dynamic Markdown resource templates**, **6 workflow prompts**, **Zero-PII** enforcement, and strict **5-star** display ratings.

- **Human Docs & Interactive Snippets:** [`https://rate.vn/mcp`](https://rate.vn/mcp)
- **Claude Connectors Directory (1-Click Install):** [`https://claude.ai/directory/rate-vn`](https://claude.ai/directory/rate-vn) (one-click install on Claude.ai, no sign-in required)
- **Official MCP Registry Manifest:** [`server.json`](./server.json) (`io.github.DOS/Rate`, schema `2025-12-11`)
- **SEP-1649 Server Card (with Tool Schemas):** [`https://rate.vn/.well-known/mcp/server-card.json`](https://rate.vn/.well-known/mcp/server-card.json)
- **Glama Verified MCP Connector:** [`https://glama.ai/mcp/connectors/io.github.DOS/Rate`](https://glama.ai/mcp/connectors/io.github.DOS/Rate)

[![Rate.vn MCP Server MCP connector - tool definition quality and endpoint health on Glama](https://glama.ai/mcp/connectors/io.github.DOS/Rate/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.DOS/Rate)

**Cursor & Claude Code (`.cursor/mcp.json` or `.mcp.json`, native Streamable HTTP):**

```json
{
  "mcpServers": {
    "rate-vn": {
      "type": "streamable-http",
      "url": "https://mcp.rate.vn"
    }
  }
}
```

```bash
# Claude Code CLI one-liner
claude mcp add --transport http rate-vn https://mcp.rate.vn
```

**Claude Desktop:** Add `https://mcp.rate.vn` as a custom connector in **Settings > Connectors** (recommended for remote MCP servers), or use the `mcp-remote` stdio bridge in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "rate-vn": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.rate.vn"]
    }
  }
}
```

**ChatGPT & OpenAI Codex CLI:**

```bash
# OpenAI Codex CLI one-liner
codex mcp add rate-vn --url https://mcp.rate.vn

# ChatGPT Connectors: add remote MCP URL https://mcp.rate.vn (Authentication: None)
```

**Gemini CLI (`~/.gemini/settings.json`):**

```json
{
  "mcpServers": {
    "rate-vn": {
      "httpUrl": "https://mcp.rate.vn"
    }
  }
}
```

**OpenClaw (`mcp.servers`):**

```json
{
  "mcp": {
    "servers": {
      "rate-vn": {
        "transport": "streamable-http",
        "url": "https://mcp.rate.vn"
      }
    }
  }
}
```

<details>
<summary><strong>Explore all 21 live read-only MCP tools</strong></summary>

| Tool                                  | Description                                                                                                                                |
| :------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------- |
| `search_verified_catalog`             | Search normalized products, services, and places across all 38 categories with brand, price, location, sector, and bank-type filters       |
| `get_22_store_offers_and_price_truth` | Fetch verified in-stock offers across 22 retail platforms, historical floor/median price truth, Deal Radar flags, and review trust summary |
| `compare_devices_by_use_case`         | Compare 2 to 4 same-category items side-by-side across standardized specs, floor prices, and weighted 5-star criteria                      |
| `audit_listing_url`                   | Inspect any marketplace or retail listing URL for catalog match, 6-level fake-discount verdict, and DOSafe + AI review seller risk         |
| `get_genuine_deals`                   | List verified below-median and cross-platform floor deals while filtering out sold-out listings, bait traps, and inflated fake sales       |
| `optimize_combo_cart`                 | Compute single-store and bounded multi-store purchase plans for 2 to 5 items while checking verified-safe merchant badges                  |
| `calculate_effective_price`           | Estimate net payable cash, installment cost, and trade-in vs resale spread after vouchers and card fees                                    |
| `get_chain_branches`                  | Resolve a brand chain or bank organization and return paginated branches with province/district location facets                            |
| `get_place_location_facets`           | Return Vietnam province and district item counts for canonical Place categories                                                            |
| `get_item_relations`                  | Return outgoing and incoming item relations (`part_of_chain`, `developed_by`, `issued_by`, `made_by`, `provided_by`, and more)             |
| `get_bank_type_facets`                | Return canonical bank classification counts (`state_owned`, `joint_stock`, `foreign`, `digital_bank`)                                      |
| `search_verified_businesses`          | Search domain-verified public businesses by query, role, and ISO country code with zero PII                                                |
| `get_business_profile`                | Fetch a domain-verified public business profile, approved catalog listings, and 5-star aggregate rating                                    |
| `get_merchant_trust_profile`          | Look up a storefront trust profile directly by merchant ID or slug with DOSafe risk and AI review manipulation score                       |
| `get_category_leaderboard`            | Rank items within a category (or across all 38 categories) by combined, buyer, expert, or criterion 5-star scores                          |
| `get_reviewer_profile`                | Fetch a public community reviewer or expert publication profile with rank tier, trust XP, and recent 5-star reviews                        |
| `get_price_history_summary`           | Summarize 30-day or 90-day min/median/max VND price bands, current lowest floor, price percentile, buy-timing signal, and store count      |
| `get_item_review_highlights`          | Fetch AI-clustered pros/cons and top high-trust verified review excerpts with 5-star ratings and canonical citation URLs                   |
| `verify_product_origin`               | Verify GTIN/EAN/UPC barcodes, brand MPN/SKU, Decree 43/111 certifications, and DOS Chain origin proofs with strict Zero-PII enforcement    |
| `match_shopping_intent`               | Match natural-language buying goals to verified in-stock picks with 5-star ratings and price truth                                         |
| `advise_buy_or_wait`                  | Advise whether to buy now or wait using 30-day EU Omnibus floors, 90-day price cycles, review trust, and verified stock depth              |

</details>

### Query the Public REST API (`https://api.rate.vn`)

Inspect the full OpenAPI 3.1 specification at [`https://api.rate.vn/v1/openapi.json`](https://api.rate.vn/v1/openapi.json), or query live endpoints immediately:

```bash
# Search verified smartphones with standardized specs and floor prices
curl -s "https://api.rate.vn/v1/products?category=smartphones&q=iphone+16&limit=5"

# Fetch genuine below-median deals filtered for fake discounts
curl -s "https://api.rate.vn/v1/deals?category=smartphones&limit=5"
```

### Live Endpoints & Discovery Manifests

| Surface                         | Live URL                                                                                                   | Notes                                                                                                              |
| :------------------------------ | :--------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| **Web Application**             | [`https://rate.vn`](https://rate.vn)                                                                       | Public catalog, truth cards, Shopping Intent Watch, comparisons, and DOS Claw Assistant (`vi`, `en`, `cs`)         |
| **REST API v1**                 | [`https://api.rate.vn`](https://api.rate.vn)                                                               | OpenAPI 3.1 schema at [`https://api.rate.vn/v1/openapi.json`](https://api.rate.vn/v1/openapi.json)                 |
| **MCP Server**                  | [`https://mcp.rate.vn`](https://mcp.rate.vn)                                                               | Streamable HTTP `v1.1.1`, 21 read-only tools + 9 resource templates + 6 prompts (alias: `https://rate.vn/api/mcp`) |
| **MCP Setup Hub**               | [`https://rate.vn/mcp`](https://rate.vn/mcp)                                                               | Human guide, client snippets, and live read-only tool catalog (`Accept: text/markdown` supported)                  |
| **MCP Server Card**             | [`https://rate.vn/.well-known/mcp/server-card.json`](https://rate.vn/.well-known/mcp/server-card.json)     | SEP-1649 Server Card with all 21 tool annotations, `inputSchema` / `outputSchema` definitions, and registry parity |
| **MCP Registry Manifest**       | [`server.json`](./server.json)                                                                             | Official MCP Registry manifest (`io.github.DOS/Rate`, schema `2025-12-11`)                                         |
| **Claude Connectors Directory** | [`https://claude.ai/directory/rate-vn`](https://claude.ai/directory/rate-vn)                               | Live community connector (`Scanned by Anthropic`, one-click install on Claude.ai, no sign-in required)             |
| **Glama MCP Directory**         | [`https://glama.ai/mcp/connectors/io.github.DOS/Rate`](https://glama.ai/mcp/connectors/io.github.DOS/Rate) | Verified first-party MCP connector (`100%` profile, live TDQS & endpoint health score)                             |
| **Legacy MCP Discovery**        | [`https://rate.vn/.well-known/mcp.json`](https://rate.vn/.well-known/mcp.json)                             | Legacy machine-readable MCP server descriptor and transport metadata                                               |
| **Agent Card**                  | [`https://rate.vn/.well-known/agent-card.json`](https://rate.vn/.well-known/agent-card.json)               | Agent discovery card for autonomous shopping workflows                                                             |
| **LLM Digests**                 | [`https://rate.vn/llms.txt`](https://rate.vn/llms.txt)                                                     | Concise agent guide (full digest at [`https://rate.vn/llms-full.txt`](https://rate.vn/llms-full.txt))              |

---

## Vietnam AI Shopping Accuracy Benchmark

Rate.vn ships a reproducible, zero-dependency 5-metric evaluation harness under [`scripts/benchmark/ai-shopping-accuracy/`](./scripts/benchmark/ai-shopping-accuracy/README.md) that evaluates live Vietnamese shopping accuracy against independent retailer ground truth (never using Rate's own database as the answer key).

### Live 25-SKU Deterministic `$0` Re-Probe (`2026-12-17`)

Measured directly against `https://mcp.rate.vn` (`pilot-results.2026-12-17.json` vs `pilot-results.2026-12-16.json`, 25 hot Vietnamese consumer tech SKUs across smartphones, laptops, tablets, earbuds, and smartwatches):

| Metric (`25` Pilot SKUs)                     | Pre-Wave-7 (`2026-12-16`) | Post-Wave-7 (`2026-12-17`) | Lift / Delta                                 |
| :------------------------------------------- | :-----------------------: | :------------------------: | :------------------------------------------- |
| **Catalog Hit Rate**                         |     `60.0%` (`15/25`)     |   **`100.0%` (`25/25`)**   | **`+40.0 pp`** (`0` misses)                  |
| **Windows Laptops Hit & Variant Match**      |      `0.0%` (`0/3`)       |    **`100.0%` (`3/3`)**    | **`+100.0 pp`** (`5/5` all laptops)          |
| **Exact Product & Variant Match**            |     `48.0%` (`12/25`)     |   **`84.0%` (`21/25`)**    | **`+36.0 pp`**                               |
| **Fake-Sale / Bait-Price Detection**         |     `44.0%` (`11/25`)     |   **`80.0%` (`20/25`)**    | **`+36.0 pp`** (`20/20` priced matched SKUs) |
| **Freshness (`<= 24h` SLA)**                 |     `12.0%` (`3/25`)      |   **`80.0%` (`20/25`)**    | **`+68.0 pp`** (`p50: 45.35h -> 6.13h`)      |
| **Citation Validity (`HTTP 200` + Variant)** |     `48.0%` (`12/25`)     |   **`84.0%` (`21/25`)**    | **`+36.0 pp`** (`25/25` raw `HTTP 200`)      |
| **Overall Composite Accuracy**               |    `32.0%` (`40/125`)     |   **`71.2%` (`89/125`)**   | **`+39.2 pp`**                               |

- Also includes a Phase 2 head-to-head `Plain LLM` vs `LLM + Rate MCP` evaluation runner (`run-head-to-head.mjs`) supporting OpenAI-compatible, Google Gemini, and Anthropic endpoints via environment keys, paired lift scoring (`aggregateHeadToHead`), and `--dry-run` contract validation.

---

## Production Performance & Quality Gates

Audited directly against live `https://rate.vn` production routes with Lighthouse CI (run `49526856041`, `main 45bf34f2`):

| Production Route                        |            Mobile Perf            |           Desktop Perf            | Accessibility | Best Practices |   SEO   |
| :-------------------------------------- | :-------------------------------: | :-------------------------------: | :-----------: | :------------: | :-----: |
| `/` (Homepage)                          | **97** (`1.24s` LCP, `0.000` CLS) | **100** (`390ms` LCP, `11ms` TBT) |    **100**    |    **100**     | **100** |
| `/smartphones`                          | **97** (`1.09s` LCP, `0.000` CLS) |  **99** (`818ms` LCP, `0ms` TBT)  |    **100**    |    **100**     | **100** |
| `/leaderboard`                          | **95** (`1.37s` LCP, `0.000` CLS) | **100** (`354ms` LCP, `13ms` TBT) |    **100**    |    **100**     | **100** |
| `/deals`                                | **99** (`1.31s` LCP, `0.000` CLS) | **100** (`401ms` LCP, `4ms` TBT)  |    **100**    |    **100**     | **100** |
| `/smartphones/samsung-galaxy-s24-ultra` | **96** (`1.37s` LCP, `0.000` CLS) | **100** (`386ms` LCP, `11ms` TBT) |    **100**    |    **100**     | **100** |

- **Sub-1.4s Mobile LCP and `0.000` CLS** across all audited production routes, with **`354ms` to `818ms` Desktop LCP**, **`0ms` to `13ms` Desktop TBT**, and **100 Accessibility / Best Practices / SEO** across all 10 mobile and desktop audits.
- **Automated Production Perf Budget Gate ([`perf-production.yml`](./.github/workflows/perf-production.yml)):** Audits live `https://rate.vn` on mobile (`Pixel 7`) across `/smartphones`, the first smartphone PDP (`<= 36 KB` CSS, `<= 430 KB` JS, `<= 76 KB` HTML), `/leaderboard`, and `/deals` (`apps/web/e2e/perf-budget-production.spec.ts`).
- **Enforced Security, Accessibility & Rating Gates:** Site-wide Content-Security-Policy (`e2e/csp-enforce.spec.ts`), WCAG 2.1 AA `axe` checks (`e2e/a11y.spec.ts`), 5-star-only rating guards (`rating-stars-guard.test.ts`, `e2e/rating-stars-only.spec.ts`), and a sub-5-minute warm PR CI pipeline ([`ci.yml`](./.github/workflows/ci.yml)) with fail-closed docs-only fast-path classification, batched PostgreSQL 17 migration replay, and 3-way sharded Playwright E2E.

---

## Open-Core Architecture & Monorepo Map

```mermaid
flowchart TB
    subgraph PublicRepo["Public Open-Core Monorepo (DOS/Rate)"]
        Web["apps/web - Next.js 16.4 + React 19.3 + Tailwind CSS v4 (rate.vn)"]
        Ext["apps/extension - Browser Extension MV3"]
        Imp["apps/importer - Normalization, Entity Matching & AI Analysis (@repo/crawlers)"]
        Shared["packages/shared-data - Zod 4 Schemas, Rules & Domain Contracts"]
        DS["packages/design-system - Shared Theme Tokens & Tailwind v4 CSS"]
    end

    subgraph AgentSurface["Dedicated API, MCP & AI Surfaces"]
        Api["api.rate.vn - OpenAPI 3.1 REST API v1"]
        Mcp["mcp.rate.vn - Streamable HTTP MCP v1.1.1 (21 Tools)"]
        Claw["DOS Claw - Push Right-Sidebar Assistant (Cmd+J)"]
    end

    subgraph CloudData["Shared Supabase Cloud PostgreSQL 17 (rate schema via DOS-Me)"]
        Catalog[("Items, Master Products & 38 Categories")]
        Offers[("Merchant Offers, Risk Scores & Price History")]
        Reviews[("Buyer/Expert Reviews & AI Anti-Seeding Signals")]
        Queue[("Atomic Crawl Queue & Run Checkpoints")]
    end

    subgraph PrivateRepo["Private Worker Engine (DOS/Rate-Services)"]
        Workers["Anti-Detect Playwright Workers & Scheduled Price Refresh"]
    end

    Web --> DS
    Web --> Shared
    Ext -->|"REST API v1"| Api
    Imp --> Shared
    Api --> Web
    Mcp --> Web
    Claw --> Web
    Web <-->|"PostgREST & RPCs"| CloudData
    Imp <-->|"Upsert Canonical Specs, Offers & AI Flags"| CloudData
    Workers <-->|"Dequeue / Heartbeat / Ack"| Queue
    Workers -->|"Raw Marketplace Payloads"| Imp
```

### Monorepo Directory Tree

```text
.
├── apps/
│   ├── web/                # @repo/web - Next.js 16.4 storefront, REST API v1, MCP v1.1.1 server, DOS Claw UI
│   ├── extension/          # @repo/extension - Browser Extension (Manifest V3) price & trust overlay (22 platforms)
│   └── importer/           # @repo/crawlers - Product normalizer, entity matcher, 100% sourced electronics seeds & AI pipelines
├── packages/
│   ├── design-system/      # @repo/design-system - Shared dark/light tokens and Tailwind CSS v4 styling
│   ├── shared-data/        # @repo/shared-data - Zod 4 schemas, rating/spec rules, Supabase client helpers
│   ├── eslint-config/      # @repo/eslint-config - Shared ESLint 9 rules
│   ├── prettier-config/    # @repo/prettier-config - Shared Prettier 3 formatting rules
│   └── typescript-config/  # @repo/typescript-config - Shared TypeScript 7.0 configs
├── scripts/
│   ├── benchmark/          # Vietnam AI Shopping Accuracy Benchmark harness (Phase 1 MCP probe & Phase 2 head-to-head)
│   ├── ci/                 # Fail-closed docs-only PR classifier & workflow invariant guards
│   ├── e2e/                # Hermetic PostgreSQL 17 + PostgREST + Playwright E2E runner
│   └── ops/                # Multi-agent task claiming, PR promotion & live Production verification helpers
├── supabase/
│   └── migrations/         # Open-Core SQL reference migrations (deployed via DOS-Me migration ledger)
└── Docs/                   # Roadmap, changelog, release runbook, design system docs, and README assets
```

### Verified 2026 Tech Stack

| Layer                     | Technology & Version                         | Role                                                                                                               |
| :------------------------ | :------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| **Web Framework**         | Next.js `16.4.5` + React `19.3`              | App Router, Server Components, Turbopack, `<ViewTransition>`, Route Handlers, Proxy                                |
| **Language & Validation** | TypeScript `7.0.2` + Zod `4.6.5`             | Strict monorepo type checking and runtime schema validation                                                        |
| **Styling & UI**          | Tailwind CSS `v4` + `@repo/design-system`    | Tokenized Dark/Light UI, native `<dialog>` & Popover API primitives, zero legacy CSS                               |
| **Internationalization**  | `next-intl` `4.14`                           | Full `vi`, `en`, and `cs` localized UI and formatted metrics (`localePrefix: 'never'`)                             |
| **Monorepo & Tooling**    | `pnpm 10.34.5` + Turborepo `2.11`            | Workspace orchestration, task caching, ESLint 9 (`--max-warnings 0`), and Prettier 3                               |
| **Database & Auth**       | Supabase Cloud PostgreSQL 17 (`rate` schema) | Item/variant/listing catalog, `pg_trgm` fuzzy search, RLS, durable quotas, DOS.Me Auth                             |
| **AI & Agent Protocols**  | Streamable HTTP MCP `v1.1.1` + OpenAPI 3.1   | 21 live MCP tools, 9 resource templates, 6 prompts, `server.json`, `.well-known` & `/llms.txt`, DOS Claw (`Cmd+J`) |
| **Testing & CI**          | Playwright `1.65` + Node Test Runner         | 3-shard hermetic E2E, Production perf budgets, CSP/a11y/5-star guards, GitHub Actions CI                           |

---

## Local Development Quickstart

### Prerequisites

- **Node.js** `>= 22.0.0`
- **pnpm** `10.34.5` (`corepack enable`)

### Run Locally

```bash
# 1. Install workspace dependencies
pnpm install

# 2. Configure Supabase environment variables (required for data-backed pages)
cp apps/web/.env.example apps/web/.env.local
# Edit apps/web/.env.local and set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY

# 3. Start the web application at http://localhost:3000
pnpm dev:web

# 4. Run typecheck, lint, unit tests, and AI shopping benchmark unit tests
pnpm --filter @repo/web typecheck
pnpm --filter @repo/web lint
pnpm --filter @repo/web test
node --test scripts/benchmark/ai-shopping-accuracy/scorer.test.mjs scripts/benchmark/ai-shopping-accuracy/head-to-head.test.mjs
```

> **Note on Database Migrations:** Production PostgreSQL (`rate` schema) is shared across the DOS ecosystem and deployed exclusively through the `DOS-Me` migration ledger (`preview -> beta -> prod`). Files under `supabase/migrations/` serve as Open-Core reference snapshots.

---

## Ecosystem Documentation

- **Product Roadmap:** [`Docs/Resources/ROADMAP.md`](./Docs/Resources/ROADMAP.md)
- **Platform Changelog:** [`Docs/Resources/CHANGELOG.md`](./Docs/Resources/CHANGELOG.md)
- **Release & Promotion Runbook:** [`Docs/Resources/RELEASE.md`](./Docs/Resources/RELEASE.md)
- **Design System & 5-Star Rating Guidelines:** [`Docs/Resources/design-system/README.md`](./Docs/Resources/design-system/README.md) & [`DESIGN.md`](./DESIGN.md)
- **AI Shopping Accuracy Benchmark Harness:** [`scripts/benchmark/ai-shopping-accuracy/README.md`](./scripts/benchmark/ai-shopping-accuracy/README.md)
- **Security Policy:** [`SECURITY.md`](./SECURITY.md)
- **AI Coding Agent Standards:** [`AGENTS.md`](./AGENTS.md)
- **Live Engineering Board:** [GitHub Project #9](https://github.com/orgs/DOS/projects/9)

## License & Attribution

This project includes code derived from **[GUST](https://github.com/nautilus-os/GUST)** by **Nautilus Labs** (`nautilus-os/GUST`), which is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**.

In accordance with GNU AGPLv3 (§4, §5, §13):
- This repository retains the GNU AGPLv3 `LICENSE`.
- Original authorship by Nautilus Labs is credited above.
- Any modifications or hosted versions must remain under GNU AGPLv3 with corresponding source available.

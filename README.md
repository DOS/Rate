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
    <a href="https://mcp.rate.vn">MCP Server</a> ·
    <a href="./Docs/Resources/ROADMAP.md">Roadmap</a> ·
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
      src="https://img.shields.io/badge/MCP-18_Tools-FF2E29?style=flat-square"
      alt="MCP 18 Tools"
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

Shoppers in Vietnam face fragmented specs, inflated strikethrough discounts, and astroturfed reviews across dozens of marketplaces and retail chains. Rate.vn brings transparent consumer intelligence into a public Open-Core monorepo.

- **5-Star Buyer-First Truth Cards:** Every rating across products, services, and places is always rendered on a unified 5-star scale (`★`), with verified Buyer ratings always shown before Expert ratings.
- **AI Review Anti-Seeding Filter:** Separates genuine buyer reviews from coin-farming, spam, and promotional astroturfing with transparent source-quality breakdowns, confidence meters, and AI pros/cons synthesis.
- **Anti-Scam Price History & Fake Discount Detector:** Tracks historical prices across 22+ official retailers and marketplaces to expose inflated list prices and bait-price traps before checkout.
- **38 Standardized Categories & 3 Locales:** Covers Products (smartphones, laptops, appliances, cameras, monitors, and more), Services (bank savings, credit cards, telecom, VPS hosting), and Places (restaurants, cafes, clinics, hotels, real estate) in `vi`, `en`, and `cs`.
- **AI-Native by Default:** Live Model Context Protocol server (`https://mcp.rate.vn`), OpenAPI 3.1 REST API (`https://api.rate.vn`), Browser Extension MV3, and the DOS Claw Push Right-Sidebar Shopping Assistant.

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
        5-star Buyer-first and Expert ratings, storage/color variants, all-time
        low tracker, and cheapest verified sellers.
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
        Genuine vs coin-spam and fake review breakdown, confidence meter, AI
        summary, and weighted buyer reviews.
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
        <strong>Verified Deal Discovery</strong><br />
        Below-median real bargains and inflated list-price alerts compared
        across 22+ official stores and marketplaces.
      </p>
    </td>
    <td width="50%" valign="top">
      <img
        src="./Docs/assets/readme/ask-rate-ai-sidebar.png"
        alt="Rate.vn Ask Rate AI DOS Claw push right-sidebar assistant summarizing 5-star buyer and expert ratings, real-price checks, and buyer pros"
        width="100%"
      />
      <p align="center">
        <strong>Ask Rate AI (DOS Claw Push Sidebar)</strong><br />
        Context-aware shopping assistant grounded in live 5-star buyer and
        expert ratings, historical floor prices, and anti-seeding signals.
      </p>
    </td>
  </tr>
</table>

---

## 10-Second Quickstart for AI Agents & Developers

### Connect via MCP (`https://mcp.rate.vn`)

Rate.vn exposes a live **Streamable HTTP** Model Context Protocol server at `https://mcp.rate.vn` (alias: `https://rate.vn/mcp`). No API key is required for the public read-only tier.

**Cursor / `.mcp.json` (native Streamable HTTP):**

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
<summary><strong>Explore all 18 live read-only MCP tools</strong></summary>

| Tool                                  | Description                                                                                                                                |
| :------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------- |
| `search_verified_catalog`             | Search normalized products, services, and places across all 38 categories with brand, price, location, sector, and bank-type filters       |
| `get_22_store_offers_and_price_truth` | Fetch verified in-stock offers across 22 retail platforms, historical floor/median price truth, Deal Radar flags, and review trust summary |
| `compare_devices_by_use_case`         | Compare 2 to 4 same-category items side-by-side across standardized specs, floor prices, and weighted 5-star criteria                      |
| `audit_listing_url`                   | Inspect any marketplace or retail listing URL for catalog match, 5-level fake-discount verdict, and DOSafe + AI review seller risk         |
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

| Surface             | Live URL                                                                                     | Notes                                                                                              |
| :------------------ | :------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- |
| **Web Application** | [`https://rate.vn`](https://rate.vn)                                                         | Public catalog, truth cards, comparisons, and DOS Claw Assistant (`vi`, `en`, `cs`)                |
| **REST API v1**     | [`https://api.rate.vn`](https://api.rate.vn)                                                 | OpenAPI 3.1 schema at [`https://api.rate.vn/v1/openapi.json`](https://api.rate.vn/v1/openapi.json) |
| **MCP Server**      | [`https://mcp.rate.vn`](https://mcp.rate.vn)                                                 | Streamable HTTP, 18 read-only tools (alias: `https://rate.vn/mcp`)                                 |
| **MCP Discovery**   | [`https://rate.vn/.well-known/mcp.json`](https://rate.vn/.well-known/mcp.json)               | Machine-readable MCP server descriptor and transport metadata                                      |
| **Agent Card**      | [`https://rate.vn/.well-known/agent-card.json`](https://rate.vn/.well-known/agent-card.json) | Agent discovery card for autonomous shopping workflows                                             |

---

## Production Performance & Quality Scorecard

Audited directly against live `https://rate.vn` production routes with Lighthouse CI (run `49526856041`, `main 45bf34f2`):

| Production Route                        |            Mobile Perf            |           Desktop Perf            | Accessibility | Best Practices |   SEO   |
| :-------------------------------------- | :-------------------------------: | :-------------------------------: | :-----------: | :------------: | :-----: |
| `/` (Homepage)                          | **97** (`1.24s` LCP, `0.000` CLS) | **100** (`390ms` LCP, `11ms` TBT) |    **100**    |    **100**     | **100** |
| `/smartphones`                          | **97** (`1.09s` LCP, `0.000` CLS) |  **99** (`818ms` LCP, `0ms` TBT)  |    **100**    |    **100**     | **100** |
| `/leaderboard`                          | **95** (`1.37s` LCP, `0.000` CLS) | **100** (`354ms` LCP, `13ms` TBT) |    **100**    |    **100**     | **100** |
| `/deals`                                | **99** (`1.31s` LCP, `0.000` CLS) | **100** (`401ms` LCP, `4ms` TBT)  |    **100**    |    **100**     | **100** |
| `/smartphones/samsung-galaxy-s24-ultra` | **96** (`1.37s` LCP, `0.000` CLS) | **100** (`386ms` LCP, `11ms` TBT) |    **100**    |    **100**     | **100** |

- **Sub-1.4s Mobile LCP and `0.000` CLS** across all audited production routes, with **`354ms` to `818ms` Desktop LCP** and **`0ms` to `13ms` Desktop Total Blocking Time (TBT)**.
- **100 Accessibility, 100 Best Practices, and 100 SEO** across all 10 mobile and desktop production audits.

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
        Mcp["mcp.rate.vn - Streamable HTTP MCP Server (18 Tools)"]
        Claw["DOS Claw - Push Right-Sidebar Shopping Assistant"]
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
│   ├── web/                # @repo/web - Next.js 16.4 storefront, REST API v1, MCP server, DOS Claw UI
│   ├── extension/          # @repo/extension - Browser Extension (Manifest V3) price & trust overlay
│   └── importer/           # @repo/crawlers - Product normalizer, entity matcher, AI spec & review pipelines
├── packages/
│   ├── design-system/      # @repo/design-system - Shared dark/light tokens and Tailwind CSS v4 styling
│   ├── shared-data/        # @repo/shared-data - Zod 4 schemas, rating/spec rules, Supabase client helpers
│   ├── eslint-config/      # @repo/eslint-config - Shared ESLint 9 rules
│   ├── prettier-config/    # @repo/prettier-config - Shared Prettier 3 formatting rules
│   └── typescript-config/  # @repo/typescript-config - Shared TypeScript 7.0 configs
├── supabase/
│   └── migrations/         # Open-Core SQL reference migrations (deployed via DOS-Me migration ledger)
└── Docs/                   # Roadmap, release runbook, design system docs, and README assets
```

### Verified 2026 Tech Stack

| Layer                     | Technology & Version                         | Role                                                                              |
| :------------------------ | :------------------------------------------- | :-------------------------------------------------------------------------------- |
| **Web Framework**         | Next.js `16.4` + React `19.3`                | App Router, Server Components, Turbopack, Route Handlers, Proxy Routing           |
| **Language & Validation** | TypeScript `7.0` + Zod `4`                   | Strict monorepo type checking and runtime schema validation                       |
| **Styling & UI**          | Tailwind CSS `v4` + `@repo/design-system`    | Tokenized Dark/Light UI, accessible components, zero legacy CSS frameworks        |
| **Internationalization**  | `next-intl` `4.14`                           | Full `vi`, `en`, and `cs` localized UI and formatted metrics                      |
| **Monorepo & Tooling**    | `pnpm 10.34` + Turborepo `2.11`              | Workspace orchestration, task caching, ESLint 9, and Prettier 3                   |
| **Database & Auth**       | Supabase Cloud PostgreSQL 17 (`rate` schema) | Relational + JSONB GIN catalog, `pg_trgm` fuzzy search, RLS, and DOS.Me Auth      |
| **AI & Agent Protocols**  | Streamable HTTP MCP + OpenAPI 3.1            | 18 live MCP tools, `.well-known` agent manifests, and DOS Claw shopping assistant |
| **Testing & CI**          | Playwright `1.65` + Node Test Runner         | End-to-end verification, 5-star rating guards, and GitHub Actions CI              |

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

# 4. Run typecheck, lint, and unit tests for @repo/web
pnpm --filter @repo/web typecheck
pnpm --filter @repo/web lint
pnpm --filter @repo/web test
```

> **Note on Database Migrations:** Production PostgreSQL (`rate` schema) is shared across the DOS ecosystem and deployed exclusively through the `DOS-Me` migration ledger (`preview -> beta -> prod`). Files under `supabase/migrations/` serve as Open-Core reference snapshots.

---

## Ecosystem Documentation

- **Product Roadmap:** [`Docs/Resources/ROADMAP.md`](./Docs/Resources/ROADMAP.md)
- **Release & Promotion Runbook:** [`Docs/Resources/RELEASE.md`](./Docs/Resources/RELEASE.md)
- **Design System & 5-Star Rating Guidelines:** [`Docs/Resources/design-system/README.md`](./Docs/Resources/design-system/README.md) & [`DESIGN.md`](./DESIGN.md)
- **Security Policy:** [`SECURITY.md`](./SECURITY.md)
- **AI Coding Agent Standards:** [`AGENTS.md`](./AGENTS.md)
- **Live Engineering Board:** [GitHub Project #9](https://github.com/orgs/DOS/projects/9)

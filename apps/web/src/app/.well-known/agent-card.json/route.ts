import { NextResponse } from 'next/server';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_DISCOVERY_CORS_HEADERS,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_SERVER_INFO,
  MCP_SUPPORTED_CATEGORY_COUNT,
} from '@/server/rate/mcp';
import { DEAL_RADAR_CATEGORY_SLUGS } from '@/server/rate/mcp-completions';

export const dynamic = 'force-static';

const CANONICAL_MCP_ORIGIN = 'https://mcp.rate.vn';
const CANONICAL_API_V1_BASE_URL = 'https://api.rate.vn/v1';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function assembleCorsHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  if (
    MCP_DISCOVERY_CORS_HEADERS &&
    typeof MCP_DISCOVERY_CORS_HEADERS === 'object'
  ) {
    for (const key of Object.keys(MCP_DISCOVERY_CORS_HEADERS)) {
      if (isUnsafeKey(key) || !HEADER_NAME_RE.test(key)) continue;
      if (
        !Object.prototype.hasOwnProperty.call(MCP_DISCOVERY_CORS_HEADERS, key)
      ) {
        continue;
      }
      const value = (MCP_DISCOVERY_CORS_HEADERS as Record<string, unknown>)[
        key
      ];
      if (
        typeof value === 'string' &&
        !CONTROL_CHAR_RE.test(value) &&
        !HAS_LONE_SURROGATE_RE.test(value)
      ) {
        headers[key] = value;
      }
    }
  }
  headers['Content-Signal'] = 'ai-train=yes, search=yes, ai-input=yes';
  headers['Access-Control-Expose-Headers'] = 'Content-Signal';
  headers['X-Content-Type-Options'] = 'nosniff';
  return headers;
}

function buildRateAgentCard() {
  return {
    name: 'Rate',
    description: `Read-only Vietnamese consumer intelligence discovery card for Rate: verified in-stock prices across 22 retail platforms and ${MCP_SUPPORTED_CATEGORY_COUNT} categories, 5-star buyer and expert ratings, EU Omnibus 30-day historical price medians, Deal Radar fake-discount audits, DOSafe scam risk signals, 6-axis Review Trust Model v2 scores, side-by-side comparisons, and multi-store Combo Cart optimization. Live read-only access is exposed via MCP Streamable HTTP, OpenAPI REST v1, and HTTP Accept: text/markdown content negotiation declared in capabilities.extensions.`,
    url: CANONICAL_RATE_ORIGIN,
    version: MCP_SERVER_INFO.version,
    provider: {
      organization: 'Rate (DOS Open-Core)',
      url: CANONICAL_RATE_ORIGIN,
    },
    iconUrl: `${CANONICAL_RATE_ORIGIN}/icon.png`,
    documentationUrl: `${CANONICAL_RATE_ORIGIN}/developers`,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        {
          uri: `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
          description:
            'Stateless read-only Streamable HTTP Model Context Protocol (MCP) server exposing verified catalog search, Deal Radar, comparisons, and 6-axis Review Trust tools.',
          required: false,
          params: {
            protocol: 'streamable-http',
            endpointUrl: CANONICAL_MCP_ORIGIN,
            compatibleAliases: [
              `${CANONICAL_RATE_ORIGIN}/mcp`,
              `${CANONICAL_RATE_ORIGIN}/api/mcp`,
            ],
            descriptorUrl: `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
            readOnly: true,
            completions: true,
            completionMethod: 'completion/complete',
            resourceTemplateCount: MCP_RESOURCE_TEMPLATE_DEFINITIONS.length,
            digestDealCategories: DEAL_RADAR_CATEGORY_SLUGS.length,
          },
        },
        {
          uri: `${CANONICAL_API_V1_BASE_URL}/openapi.json`,
          description:
            'Read-only Rate REST OpenAPI v1 specification and RFC 9727 API Catalog.',
          required: false,
          params: {
            baseUrl: CANONICAL_API_V1_BASE_URL,
            compatibleBaseUrlAlias: `${CANONICAL_RATE_ORIGIN}/api/v1/rate`,
            openApiUrl: `${CANONICAL_API_V1_BASE_URL}/openapi.json`,
            compatibleOpenApiAlias: `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
            apiCatalogUrl: `${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
            readOnly: true,
          },
        },
        {
          uri: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
          description:
            'HTTP Accept: text/markdown content negotiation for low-token Markdown Truth Cards plus llms.txt and llms-full.txt discovery.',
          required: false,
          params: {
            accept: 'text/markdown',
            llmsTxtUrl: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
            llmsFullTxtUrl: `${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
            readOnly: true,
          },
        },
        {
          uri: `${CANONICAL_RATE_ORIGIN}/developers#citation-and-rating-policy`,
          description:
            'Read-only citation, canonical cookie-only URL, and strict 5-star rating display policy for AI agents.',
          required: false,
          params: {
            readOnly: true,
            authentication: 'none',
            displayScale: '5-star',
            minStars: 0,
            maxStars: 5,
            requireCanonicalCitationUrl: true,
            requireFreshnessTimestamp: true,
            canonicalOrigin: CANONICAL_RATE_ORIGIN,
            localeRouting: 'cookie-only',
            guidance:
              'Display all buyer and expert ratings strictly on a 5-star scale with a star symbol (for example ★ 4.6). Never display bare numbers or non-5-star denominators to end users.',
          },
        },
      ],
    },
    supportsAuthenticatedExtendedCard: false,
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/markdown', 'application/json'],
    skills: [
      {
        id: 'search-verified-catalog',
        name: 'Search Verified Catalog',
        description: `Search published products, services, organizations, and local places across ${MCP_SUPPORTED_CATEGORY_COUNT} categories and 22 Vietnamese retail platforms with live in-stock market floor prices and 5-star ratings.`,
        tags: ['shopping', 'prices', 'catalog', 'vietnam', 'ratings'],
        examples: [
          'Find the lowest verified in-stock price for iPhone 16 Pro Max 256GB VN/A across Vietnamese retailers.',
          'Search top-rated inverter air conditioners under 12,000,000 VND with 5-star buyer and expert scores.',
        ],
        inputModes: ['text/plain', 'application/json'],
        outputModes: ['application/json', 'text/markdown'],
      },
      {
        id: 'audit-genuine-deals',
        name: 'Audit Genuine Deals & Fake-Sale Traps',
        description:
          'Retrieve Cross-Platform Deal Radar genuine deals and flagged fake-sale traps benchmarked against EU Omnibus 30-day rolling historical price medians.',
        tags: ['deals', 'price-history', 'anti-fake-discount', 'omnibus'],
        examples: [
          'List genuine laptop deals on Shopee with verified savings against the 30-day market median.',
          'Check whether a discounted smartphone offer is a real price drop or an inflated strikethrough trap.',
        ],
        inputModes: ['text/plain', 'application/json'],
        outputModes: ['application/json', 'text/markdown'],
      },
      {
        id: 'compare-and-rank',
        name: 'Compare Devices & Optimize Combo Carts',
        description:
          'Compare same-category products side-by-side with persona-weighted 5-star leaderboards, VN/A effective price estimates, and single-store vs multi-store Combo Cart optimization.',
        tags: ['compare', 'leaderboard', 'combo-cart', 'specs'],
        examples: [
          'Compare iPhone 16 Pro and Galaxy S25 Ultra on camera, battery, and verified market floor price.',
          'Optimize a multi-item Combo Cart across high-trust stores with minimum total checkout cost.',
        ],
        inputModes: ['text/plain', 'application/json'],
        outputModes: ['application/json', 'text/markdown'],
      },
      {
        id: 'inspect-listing-and-merchant-trust',
        name: 'Inspect Listing & Merchant Trust',
        description:
          'Inspect Vietnamese retail product or shop URLs for fake-discount risk, DOSafe scam intelligence, and 6-axis Review Trust Model v2 authenticity verdicts.',
        tags: ['scam-check', 'merchant-trust', 'review-trust', 'dosafe'],
        examples: [
          'Inspect a Shopee or Lazada listing URL for fake strikethrough pricing and seller scam risk.',
          'Check the 6-axis Review Trust Model v2 verdict and DOSafe risk profile for an online merchant.',
        ],
        inputModes: ['text/plain', 'application/json'],
        outputModes: ['application/json', 'text/markdown'],
      },
      {
        id: 'match-shopping-intent',
        name: 'Match Natural-Language Shopping Intent',
        description:
          'Parse Vietnamese or English natural-language shopping goals with optional budget, spec, trust, and deal overrides to return verified in-stock catalog matches, 5-star ratings, and deal verdicts.',
        tags: [
          'shopping-intent',
          'natural-language',
          'recommendations',
          'deals',
          'vietnam',
        ],
        examples: [
          'Find a 16GB RAM laptop under 25,000,000 VND with genuine discounts from trusted Vietnamese sellers.',
          'Match a Samsung smartphone with at least 256GB storage and 4.5-star buyer ratings under 15M VND.',
        ],
        inputModes: ['text/plain', 'application/json'],
        outputModes: ['application/json', 'text/markdown'],
      },
      {
        id: 'advise-buy-or-wait',
        name: 'Advise Buy or Wait Timing',
        description:
          'Evaluate a product slug using 30-day EU Omnibus price floors, 90-day cycle percentiles, review trust, and verified stock depth to return a buy_now, good_price, wait_for_drop, or avoid_inflated timing verdict with target price and canonical citation.',
        tags: [
          'buy-or-wait',
          'price-timing',
          'omnibus',
          'price-history',
          'vietnam',
        ],
        examples: [
          'Should I buy apple-iphone-16-pro-max-256gb now or wait for a price drop?',
          'Give a buy-or-wait verdict with confidence score and suggested target price for a Vietnamese laptop slug.',
        ],
        inputModes: ['text/plain', 'application/json'],
        outputModes: ['application/json', 'text/markdown'],
      },
      {
        id: 'verify-product-origin',
        name: 'Verify Product Origin & GS1 Barcodes',
        description: `Verify retail GTIN-8/12/13/14 barcodes, brand MPNs, Rate slugs, or DOS Chain origin_uid attestations via MCP verify_product_origin, or GTIN-8/12/13/14 barcodes only via GET ${CANONICAL_API_V1_BASE_URL}/origin-lookup?code=<gtin>, for physical Country of Origin, Vietnam Decree 43/2017 and 111/2021 certifications, canonical ${CANONICAL_RATE_ORIGIN} citations, and 5-star ratings. Strictly keeps GS1 prefix registration country separate from physical manufacturing Country of Origin (fail-closed on conflict). Zero-PII: strictly refuses personal IMEI, device serial numbers, CCCD, emails, phones, and invoices.`,
        tags: [
          'origin',
          'gs1-barcode',
          'decree-43',
          'dos-chain',
          'zero-pii',
          'vietnam',
        ],
        examples: [
          'Verify GTIN 8934563138165 via verify_product_origin and keep GS1 prefix country separate from physical manufacturing Country of Origin.',
          `Check Vietnam Decree 43/2017 labeling, DOS Chain attestation, and canonical ${CANONICAL_RATE_ORIGIN} citation for a retail product barcode without passing IMEI or serial numbers.`,
        ],
        inputModes: ['text/plain', 'application/json'],
        outputModes: ['application/json', 'text/markdown'],
      },
    ],
  };
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: assembleCorsHeaders(),
  });
}

export async function GET() {
  const headers = assembleCorsHeaders();
  headers['Content-Type'] = 'application/json; charset=utf-8';
  headers['Cache-Control'] =
    'public, s-maxage=3600, stale-while-revalidate=86400';

  return NextResponse.json(buildRateAgentCard(), {
    status: 200,
    headers,
  });
}

import '@/app/style/responsive-table.css';
import type { Metadata } from 'next';
import JsonLd from '@/components/seo/JsonLd';
import {
  defaultTwitterCard,
  developersWebApiJsonLd,
  pageOpenGraph,
} from '@/lib/seo';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import PageShell from '../components/page-shell';
import LazyApiPlaygroundClient from '@/components/developers/LazyApiPlaygroundClient';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatNumber } from '@/lib/locale-format';
import { handleIsrPlatformStatsError } from '@/lib/isr-guards';
import { EMPTY_RATE_PLATFORM_STATS } from '@/lib/rate-api';
import { getCachedRatePlatformStats } from '@/server/rate';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import ClientMessages from '@/components/providers/ClientMessages';

// Cached after the first request, refreshed every hour or when the
// worker revalidates its cache tags (DOS/Rate#491).
export const revalidate = 3600;

function buildDevelopersSeoTitle(baseTitle: string): string {
  return baseTitle.includes('Rate API') && baseTitle.includes('Rate MCP Server')
    ? baseTitle
    : `Rate API & Rate MCP Server - ${baseTitle}`;
}

function buildDevelopersSeoDescription(baseDesc: string): string {
  return baseDesc.includes('Rate API') && baseDesc.includes('Rate MCP Server')
    ? baseDesc
    : `${baseDesc} Rate API & Rate MCP Server (/api/mcp, /.well-known/mcp.json, https://api.rate.vn/v1/openapi.json).`;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const t = await getTranslations({ locale: lang, namespace: 'developers' });
  const seoTitle = buildDevelopersSeoTitle(t('seoTitle'));
  const seoDescription = buildDevelopersSeoDescription(t('seoDesc'));
  const canonicalUrl = 'https://rate.vn/developers';
  const openGraph = {
    ...pageOpenGraph(lang, canonicalUrl),
    title: seoTitle,
    description: seoDescription,
  };
  return {
    title: seoTitle,
    description: seoDescription,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title: seoTitle,
      description: seoDescription,
    },
  };
}

// Titles: developers.groupTitles.<key> (DOS/Rate#1372).
const TEN_FIELD_GROUPS = [
  {
    order: 1,
    key: 'launch',
    fields: 'announced, status, release_date, model_variants',
  },
  {
    order: 2,
    key: 'body',
    fields:
      'dimensions, weight_g, build_materials, sim_type, ip_rating, colors',
  },
  {
    order: 3,
    key: 'display',
    fields:
      'type, size_inches, resolution, refresh_rate_hz, peak_brightness_nits, protection_glass',
  },
  {
    order: 4,
    key: 'platform',
    fields: 'os, chipset, cpu_cores, gpu, antutu_score, geekbench_score',
  },
  {
    order: 5,
    key: 'memory',
    fields: 'ram_options_gb, storage_options_gb, storage_type, card_slot',
  },
  {
    order: 6,
    key: 'cameras',
    fields:
      'main_camera, second_camera, third_camera, fourth_camera, front_camera',
  },
  {
    order: 7,
    key: 'audio',
    fields: 'loudspeaker_type, jack_3_5mm, hi_res_audio, spatial_audio',
  },
  {
    order: 8,
    key: 'connectivity',
    fields: 'wlan_wifi, bluetooth, gps_positioning, nfc, usb_type, uwb_support',
  },
  {
    order: 9,
    key: 'battery',
    fields:
      'capacity_mah, wired_charging_w, wireless_charging_w, reverse_charging, battery_life_endurance',
  },
  {
    order: 10,
    key: 'misc',
    fields: 'sensors_list, sar_eu_w_kg, energy_label, price_launch_reference',
  },
] as const;

const MCP_TOOL_KEYS = [
  'search_verified_catalog',
  'get_22_store_offers_and_price_truth',
  'compare_devices_by_use_case',
  'audit_listing_url',
  'get_genuine_deals',
  'optimize_combo_cart',
  'calculate_effective_price',
  'get_chain_branches',
  'get_place_location_facets',
  'get_item_relations',
  'get_bank_type_facets',
  'search_verified_businesses',
  'get_business_profile',
  'get_merchant_trust_profile',
  'get_category_leaderboard',
  'get_reviewer_profile',
  'get_price_history_summary',
  'get_item_review_highlights',
  'verify_product_origin',
  'match_shopping_intent',
  'advise_buy_or_wait',
] as const;

type McpToolKey = (typeof MCP_TOOL_KEYS)[number];

interface McpToolGroupSpec {
  readonly id:
    'catalog_price' | 'reviews_trust' | 'compare_deals' | 'business_places';
  readonly defaultOpen?: boolean;
  readonly tools: readonly McpToolKey[];
}

const MCP_TOOL_GROUPS: readonly McpToolGroupSpec[] = [
  {
    id: 'catalog_price',
    defaultOpen: true,
    tools: [
      'search_verified_catalog',
      'get_22_store_offers_and_price_truth',
      'get_price_history_summary',
      'calculate_effective_price',
      'optimize_combo_cart',
      'advise_buy_or_wait',
    ],
  },
  {
    id: 'reviews_trust',
    tools: [
      'get_item_review_highlights',
      'get_merchant_trust_profile',
      'get_reviewer_profile',
      'audit_listing_url',
      'verify_product_origin',
    ],
  },
  {
    id: 'compare_deals',
    tools: [
      'compare_devices_by_use_case',
      'get_genuine_deals',
      'get_category_leaderboard',
      'get_item_relations',
      'match_shopping_intent',
    ],
  },
  {
    id: 'business_places',
    tools: [
      'search_verified_businesses',
      'get_business_profile',
      'get_chain_branches',
      'get_place_location_facets',
      'get_bank_type_facets',
    ],
  },
] as const;

type EndpointGroupId =
  'core_catalog' | 'lookup_compare' | 'merchants_reviews' | 'meta_mcp_write';

const ENDPOINT_GROUP_PATHS: Readonly<
  Record<EndpointGroupId, readonly string[]>
> = {
  core_catalog: [
    'GET /api/v1/rate/products',
    'GET /api/v1/rate/products/[slug]',
    'GET /api/v1/rate/compare',
    'GET /api/v1/rate/combo-cart',
    'GET /api/v1/rate/deals',
  ],
  lookup_compare: [
    'GET /api/v1/rate/item-size/[slug]',
    'GET /api/v1/rate/chains/[slug]/branches',
    'GET /api/v1/rate/versus',
    'GET /api/v1/rate/watchlist',
    'GET /api/v1/rate/lookup',
    'GET /api/v1/rate/inspect',
  ],
  merchants_reviews: [
    'GET /api/v1/rate/extension/lookup',
    'POST /api/v1/rate/extension/ingest',
    'GET /api/v1/rate/merchants',
    'GET /api/v1/rate/merchants/[id]',
    'GET /api/v1/rate/merchants/directory',
    'GET /api/v1/rate/businesses',
    'GET /api/v1/rate/businesses/[slug]',
    'GET /api/v1/rate/reviews',
    'GET /api/v1/rate/leaderboard',
  ],
  meta_mcp_write: [
    'GET /api/v1/rate/og',
    'GET /api/v1/rate/stats',
    'GET /api/v1/rate/openapi.json',
    'POST /api/mcp',
    'GET /.well-known/mcp.json',
    'GET /llms.txt',
    'POST /api/v1/rate/reviews',
    'POST /api/reviews/[id]/vote',
  ],
};

interface DevelopersDeclutterCopy {
  readonly mcpReadOnlySectionNote: string;
  readonly mcpGroupLabels: Readonly<Record<McpToolGroupSpec['id'], string>>;
  readonly endpointGroupLabels: Readonly<Record<EndpointGroupId, string>>;
  readonly versioningDetailsSummary: string;
  readonly schemaDetailsSummary: string;
  readonly layersDetailsSummary: string;
  readonly countSuffixTools: string;
  readonly countSuffixEndpoints: string;
  readonly countSuffixGroups: string;
}

const DEVELOPERS_DECLUTTER_COPY: Readonly<
  Record<'vi' | 'en', DevelopersDeclutterCopy>
> = {
  vi: {
    mcpReadOnlySectionNote:
      'Tất cả 21 công cụ chỉ đọc (Read-only, readOnlyHint: true) và trả về nguồn trích dẫn rate.vn.',
    mcpGroupLabels: {
      catalog_price: 'Danh mục & Giá thật',
      reviews_trust: 'Đánh giá & Độ tin cậy',
      compare_deals: 'So sánh & Deal thật',
      business_places: 'Doanh nghiệp & Địa điểm',
    },
    endpointGroupLabels: {
      core_catalog: 'Cốt lõi: Sản phẩm, So sánh & Deal',
      lookup_compare: 'Tra cứu URL, Biến thể & Theo dõi giá',
      merchants_reviews: 'Cửa hàng, Doanh nghiệp, Đánh giá & Extension',
      meta_mcp_write: 'Metadata, OpenAPI, MCP & Ghi dữ liệu có xác thực',
    },
    versioningDetailsSummary: 'Xem chi tiết cam kết tương thích & header RFC',
    schemaDetailsSummary: 'Xem đầy đủ 10 nhóm trường JSONB chuẩn hóa',
    layersDetailsSummary: 'Xem chi tiết kiến trúc 4 tầng của Rate Platform',
    countSuffixTools: 'công cụ',
    countSuffixEndpoints: 'endpoint',
    countSuffixGroups: 'nhóm',
  },
  en: {
    mcpReadOnlySectionNote:
      'All 21 tools are read-only (readOnlyHint: true) and return canonical rate.vn citation URLs.',
    mcpGroupLabels: {
      catalog_price: 'Catalog & Price Truth',
      reviews_trust: 'Reviews & Trust',
      compare_deals: 'Compare & Genuine Deals',
      business_places: 'Business & Places',
    },
    endpointGroupLabels: {
      core_catalog: 'Core: Products, Compare & Deals',
      lookup_compare: 'URL Lookup, Item Size & Watchlist',
      merchants_reviews: 'Merchants, Businesses, Reviews & Extension',
      meta_mcp_write: 'Metadata, OpenAPI, MCP & Authenticated Writes',
    },
    versioningDetailsSummary:
      'Show compatibility guarantees & RFC header details',
    schemaDetailsSummary: 'Show all 10 normalized JSONB field groups',
    layersDetailsSummary: 'Show Rate Platform 4-layer architecture details',
    countSuffixTools: 'tools',
    countSuffixEndpoints: 'endpoints',
    countSuffixGroups: 'groups',
  },
};

const MCP_CLIENT_CONFIG_SNIPPET = [
  '// .mcp.json / .cursor/mcp.json / DOSClaw (native HTTP)',
  '// Compatible aliases: https://rate.vn/mcp, https://rate.vn/api/mcp',
  JSON.stringify(
    {
      mcpServers: {
        'rate-vn': {
          type: 'streamable-http',
          url: 'https://mcp.rate.vn',
        },
      },
    },
    null,
    2
  ),
  '',
  '// claude_desktop_config.json (stdio bridge)',
  JSON.stringify(
    {
      mcpServers: {
        'rate-vn': {
          command: 'npx',
          args: ['-y', 'mcp-remote', 'https://mcp.rate.vn'],
        },
      },
    },
    null,
    2
  ),
].join('\n');

const MCP_JSON_RPC_CURL_SNIPPET = [
  '# REST API v1 base: https://api.rate.vn/v1 (alias: https://rate.vn/api/v1/rate)',
  '# MCP endpoint: https://mcp.rate.vn (aliases: https://rate.vn/mcp, https://rate.vn/api/mcp)',
  "curl -sS -X POST 'https://mcp.rate.vn' \\",
  "  -H 'Content-Type: application/json' \\",
  "  -H 'Accept: application/json, text/event-stream' \\",
  '  --data-raw \'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"optimize_combo_cart","arguments":{"items":["apple-iphone-16-128gb","apple-airpods-pro-2-usb-c"],"maxStores":2,"minTrust":80}}}\'',
].join('\n');

interface VersioningPolicyCopy {
  breadcrumbAriaLabel: string;
  mcpDedicatedGuideLabel: string;
  mcpServerCardLabel: string;
  aiPluginLabel: string;
  agentCardLabel: string;
  llmsFullLabel: string;
  badge: string;
  heading: string;
  subtitle: string;
  stabilityTitle: string;
  stabilityBody: string;
  sunsetTitle: string;
  sunsetBody: string;
  rateLimitTitle: string;
  rateLimitBody: string;
  githubLinkLabel: string;
}

const VERSIONING_POLICY_COPY: Readonly<
  Record<'vi' | 'en', VersioningPolicyCopy>
> = {
  vi: {
    breadcrumbAriaLabel: 'Đường dẫn',
    mcpDedicatedGuideLabel: 'Trang hướng dẫn Rate MCP Server (/mcp)',
    mcpServerCardLabel: 'MCP Server Card chuẩn SEP-1649',
    aiPluginLabel: 'Manifest AI Plugin (ai-plugin.json)',
    agentCardLabel: 'Thẻ Agent Card chỉ đọc (agent-card.json)',
    llmsFullLabel: 'Tài liệu đầy đủ cho LLM (/llms-full.txt)',
    badge: 'Chính sách phiên bản & ngừng hỗ trợ',
    heading: 'Rate API - Chính sách Versioning, Deprecation & Sunset',
    subtitle:
      'Cam kết tương thích ngược minh bạch cho ứng dụng, trình duyệt mở rộng và tác nhân AI tích hợp trực tiếp với Rate API v1.',
    stabilityTitle: 'Phiên bản theo đường dẫn (/api/v1/rate/*)',
    stabilityBody:
      'Mọi thay đổi trong nhánh v1 (https://api.rate.vn/v1/* và /api/v1/rate/*) chỉ bổ sung trường JSON hoặc tham số tùy chọn, không phá vỡ hợp đồng hiện có.',
    sunsetTitle: 'Thông báo Deprecation & Sunset (RFC 8594)',
    sunsetBody:
      'Bất kỳ thay đổi phá vỡ cấu trúc nào sẽ phát hành ở phiên bản chính mới (/api/v2/rate/*) kèm header Deprecation, Sunset và Link rel="successor-version" trước tối thiểu 90 ngày (tiêu chuẩn 180 ngày).',
    rateLimitTitle: 'Header giới hạn tần suất chuẩn RFC',
    rateLimitBody:
      'Các endpoint công khai phát hành chuẩn RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy và Retry-After khi trả HTTP 429 để AI agent tự điều tiết.',
    githubLinkLabel: 'Theo dõi changelog & mã nguồn trên GitHub DOS/Rate',
  },
  en: {
    breadcrumbAriaLabel: 'Breadcrumb',
    mcpDedicatedGuideLabel: 'Dedicated Rate MCP Server Guide (/mcp)',
    mcpServerCardLabel: 'SEP-1649 MCP Server Card',
    aiPluginLabel: 'AI Plugin Manifest (ai-plugin.json)',
    agentCardLabel: 'Read-only Agent Card (agent-card.json)',
    llmsFullLabel: 'Full AI Agent Guide (/llms-full.txt)',
    badge: 'Versioning & Lifecycle Policy',
    heading: 'Rate API - Versioning, Deprecation & Sunset Policy',
    subtitle:
      'Predictable backwards-compatibility guarantees for developer apps, browser extensions, and AI agents integrating with Rate API v1.',
    stabilityTitle: 'Explicit URL-Path Versioning (/api/v1/rate/*)',
    stabilityBody:
      'All changes within v1 (https://api.rate.vn/v1/* and /api/v1/rate/*) are strictly additive (optional query parameters and additive JSON fields) and never break existing clients.',
    sunsetTitle: 'RFC 8594 Deprecation & Sunset Headers',
    sunsetBody:
      'Breaking changes require a new major path (/api/v2/rate/*) with at least a 90-day minimum (180-day standard) advance notice communicated via Deprecation, Sunset, and Link rel="successor-version" headers.',
    rateLimitTitle: 'Standard RFC Rate-Limit Headers',
    rateLimitBody:
      'Public read endpoints advertise RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, and RateLimit-Policy headers (plus Retry-After on HTTP 429) for real-time agent throttling.',
    githubLinkLabel: 'Track releases and source code on GitHub DOS/Rate',
  },
};

interface ApiEndpointSpec {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly displayPath?: string;
  readonly auth: string;
  readonly cache: string;
  readonly queryParams: string;
  readonly summary: string;
}

export default async function DevelopersPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const lang = normalizeRateLocale(locale);
  const [stats, t, tNav] = await Promise.all([
    // Fail open for build-time/unconfigured previews, but rethrow runtime DB
    // outages so 1-hour ISR retains the last known-good stats (DOS/Rate#4896).
    getCachedRatePlatformStats().catch((error: unknown) =>
      handleIsrPlatformStatsError(
        'developers platform stats',
        error,
        EMPTY_RATE_PLATFORM_STATS
      )
    ),
    getTranslations({ locale: lang, namespace: 'developers' }),
    getTranslations({ locale: lang, namespace: 'rate.nav' }),
  ]);

  const apiEndpointsSpec: ApiEndpointSpec[] = [
    {
      method: 'GET',
      path: '/api/v1/rate/products',
      auth: t('authPublic'),
      cache: 's-maxage=60, stale-while-revalidate=300',
      queryParams: t('ep1Params'),
      summary: t('ep1Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/products/[slug]',
      auth: t('authPublic'),
      cache: 's-maxage=60, stale-while-revalidate=300',
      queryParams: t('ep2Params'),
      summary: t('ep2Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/item-size/[slug]',
      auth: t('authPublic'),
      cache: 's-maxage=300, stale-while-revalidate=600',
      queryParams: t('ep25Params'),
      summary: t('ep25Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/chains/[slug]/branches',
      auth: t('authPublic'),
      cache: 's-maxage=300, stale-while-revalidate=600',
      queryParams: t('ep26Params'),
      summary: t('ep26Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/compare',
      auth: t('authPublic'),
      cache: 's-maxage=60, stale-while-revalidate=300',
      queryParams: t('ep3Params'),
      summary: t('ep3Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/versus',
      auth: t('authPublic'),
      cache: 's-maxage=300, stale-while-revalidate=600',
      queryParams: t('ep15Params'),
      summary: t('ep15Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/watchlist',
      auth: t('authPublic'),
      cache: 's-maxage=30, stale-while-revalidate=120',
      queryParams: t('ep4Params'),
      summary: t('ep4Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/combo-cart',
      displayPath: 'https://api.rate.vn/v1/combo-cart',
      auth: t('authPublic'),
      cache: 's-maxage=60, stale-while-revalidate=300',
      queryParams: t('ep23Params'),
      summary: t('ep23Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/lookup',
      auth: t('authPublic'),
      cache: 's-maxage=30, stale-while-revalidate=120',
      queryParams: t('ep5Params'),
      summary: t('ep5Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/inspect',
      auth: t('authPublic'),
      cache: 's-maxage=30, stale-while-revalidate=120',
      queryParams: t('ep6Params'),
      summary: t('ep6Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/extension/lookup',
      auth: t('authPublic'),
      cache: 's-maxage=30, stale-while-revalidate=120',
      queryParams: t('ep7Params'),
      summary: t('ep7Summary'),
    },
    {
      method: 'POST',
      path: '/api/v1/rate/extension/ingest',
      auth: t('authOptIn'),
      cache: t('cacheNoStoreQueue'),
      queryParams: t('ep8Params'),
      summary: t('ep8Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/merchants',
      auth: t('authPublic'),
      cache: 's-maxage=60, stale-while-revalidate=300',
      queryParams: t('ep9Params'),
      summary: t('ep9Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/merchants/[id]',
      auth: t('authPublic'),
      cache: 's-maxage=60, stale-while-revalidate=300',
      queryParams: t('ep10Params'),
      summary: t('ep10Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/merchants/directory',
      auth: t('authPublic'),
      cache: 's-maxage=60, stale-while-revalidate=300',
      queryParams: t('ep19Params'),
      summary: t('ep19Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/businesses',
      auth: t('authPublic'),
      cache: 's-maxage=120, stale-while-revalidate=300',
      queryParams: t('ep27Params'),
      summary: t('ep27Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/businesses/[slug]',
      auth: t('authPublic'),
      cache: 's-maxage=120, stale-while-revalidate=300',
      queryParams: t('ep28Params'),
      summary: t('ep28Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/reviews',
      auth: t('authPublic'),
      cache: 's-maxage=60, stale-while-revalidate=300',
      queryParams: t('ep16Params'),
      summary: t('ep16Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/leaderboard',
      auth: t('authPublic'),
      cache: 's-maxage=300, stale-while-revalidate=600',
      queryParams: t('ep17Params'),
      summary: t('ep17Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/deals',
      auth: t('authPublic'),
      cache: 's-maxage=120, stale-while-revalidate=300',
      queryParams: t('ep18Params'),
      summary: t('ep18Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/og',
      displayPath: 'https://api.rate.vn/v1/og',
      auth: t('authPublic'),
      cache: 's-maxage=3600, stale-while-revalidate=86400',
      queryParams: t('ep24Params'),
      summary: t('ep24Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/stats',
      auth: t('authPublic'),
      cache: 's-maxage=60, stale-while-revalidate=300',
      queryParams: t('ep11Params'),
      summary: t('ep11Summary'),
    },
    {
      method: 'GET',
      path: '/api/v1/rate/openapi.json',
      auth: t('authPublic'),
      cache: 's-maxage=3600, stale-while-revalidate=86400',
      queryParams: t('ep12Params'),
      summary: t('ep12Summary'),
    },
    {
      method: 'POST',
      path: '/api/mcp',
      auth: t('authPublicMcp'),
      cache: t('cacheNoStoreMcp'),
      queryParams: t('ep20Params'),
      summary: t('ep20Summary'),
    },
    {
      method: 'GET',
      path: '/.well-known/mcp.json',
      auth: t('authPublic'),
      cache: 's-maxage=3600, stale-while-revalidate=86400',
      queryParams: t('ep21Params'),
      summary: t('ep21Summary'),
    },
    {
      method: 'GET',
      path: '/llms.txt',
      auth: t('authPublic'),
      cache: 's-maxage=3600, stale-while-revalidate=86400',
      queryParams: t('ep22Params'),
      summary: t('ep22Summary'),
    },
    {
      method: 'POST',
      path: '/api/v1/rate/reviews',
      auth: t('authBearer'),
      cache: t('cacheNoStoreRpc'),
      queryParams: t('ep13Params'),
      summary: t('ep13Summary'),
    },
    {
      method: 'POST',
      path: '/api/reviews/[id]/vote',
      auth: t('authBearer'),
      cache: t('cacheNoStoreTrigger'),
      queryParams: t('ep14Params'),
      summary: t('ep14Summary'),
    },
  ];

  const populatedCategorySlugs = stats.categoriesWithCounts
    .filter((cat) => cat.productCount > 0)
    .map((cat) => cat.slug);
  const policyCopy = VERSIONING_POLICY_COPY[lang];
  const declutterCopy = DEVELOPERS_DECLUTTER_COPY[lang];

  const groupedMcpKeys = new Set<McpToolKey>(
    MCP_TOOL_GROUPS.flatMap((group) => group.tools)
  );
  const unmappedMcpKeys = MCP_TOOL_KEYS.filter(
    (key) => !groupedMcpKeys.has(key)
  );
  const mcpToolGroups: readonly McpToolGroupSpec[] = MCP_TOOL_GROUPS.map(
    (group) =>
      group.id === 'catalog_price' && unmappedMcpKeys.length > 0
        ? { ...group, tools: [...group.tools, ...unmappedMcpKeys] }
        : group
  );

  const endpointByKey = new Map<string, ApiEndpointSpec>(
    apiEndpointsSpec.map((ep) => [`${ep.method} ${ep.path}`, ep])
  );
  const endpointGroups: readonly {
    readonly id: EndpointGroupId;
    readonly defaultOpen: boolean;
    readonly label: string;
    readonly endpoints: readonly ApiEndpointSpec[];
  }[] = (
    [
      'core_catalog',
      'lookup_compare',
      'merchants_reviews',
      'meta_mcp_write',
    ] as const
  ).map((id) => ({
    id,
    defaultOpen: id === 'core_catalog',
    label: declutterCopy.endpointGroupLabels[id],
    endpoints: ENDPOINT_GROUP_PATHS[id]
      .map((key) => endpointByKey.get(key))
      .filter((ep): ep is ApiEndpointSpec => ep !== undefined),
  }));

  return (
    <ClientMessages scope="developers">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <ScrollReadingProgress />
        <JsonLd
          data={developersWebApiJsonLd({
            locale: lang,
            name: buildDevelopersSeoTitle(t('seoTitle')),
            description: buildDevelopersSeoDescription(t('seoDesc')),
            homeLabel: tNav('home'),
            developersLabel: tNav('developers'),
          })}
        />
        {/* Hero Header */}
        <section className="border-b-[1px] border-solid border-border-subtle bg-elevated py-[48px]! text-fg-primary">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <nav
              aria-label={policyCopy.breadcrumbAriaLabel}
              data-testid="breadcrumb"
              className="mb-[14px]"
            >
              <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                <li>
                  <IntentLink
                    href="/"
                    data-slot="link"
                    className="inline-flex min-h-[44px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline sm:min-h-[24px] lg:min-h-0"
                  >
                    {tNav('home')}
                  </IntentLink>
                </li>
                <li aria-hidden="true" className="text-fg-muted">
                  /
                </li>
                <li
                  aria-current="page"
                  className="font-semibold text-fg-primary"
                >
                  {tNav('developers')}
                </li>
              </ol>
            </nav>
            <div className="grid grid-cols-1 items-center gap-[24px] lg:grid-cols-12">
              <div className="lg:col-span-8">
                <Badge variant="brand" className="mb-[12px] px-[12px] py-[4px]">
                  <RouteUiIcon
                    name="codeSquare"
                    aria-hidden="true"
                    className="text-ink-primary"
                  />
                  <span>{t('heroBadge')}</span>
                </Badge>
                <h1 className="mb-[12px]! text-[clamp(1.75rem,3vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.02em] text-fg-primary!">
                  {t('heroTitlePrefix')} -{' '}
                  <span className="text-ink-primary">
                    Rate API &amp; Rate MCP Server ({t('heroTitleHighlight')})
                  </span>
                </h1>
                <p
                  data-testid="developers-hero-subtitle"
                  className="mb-[20px]! max-w-[65ch] text-[17px] leading-[1.6]! text-fg-secondary!"
                >
                  {t('heroDescPrefix')}{' '}
                  <code className="font-mono text-ink-primary">rate.*</code>{' '}
                  (Rate API &amp; Rate MCP Server). {t('heroDescSuffix')}
                </p>
                <div className="flex flex-wrap items-center gap-[8px]">
                  <Button
                    variant="primary"
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    asChild
                  >
                    <a href="#playground">{t('btnPlayground')}</a>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    wrap
                    className="min-h-[44px] text-fg-primary underline-offset-4 hover:bg-surface hover:underline sm:min-h-9"
                    asChild
                  >
                    <a href="#mcp">{t('btnMcpDocs')}</a>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    wrap
                    className="min-h-[44px] text-fg-primary underline-offset-4 hover:bg-surface hover:underline sm:min-h-9"
                    asChild
                  >
                    <a
                      href="https://api.rate.vn/v1/openapi.json"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {t('btnOpenApiSpec')}
                    </a>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    wrap
                    className="min-h-[44px] text-fg-primary underline-offset-4 hover:bg-surface hover:underline sm:min-h-9"
                    asChild
                  >
                    <a
                      href="https://github.com/DOS/Rate"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <RouteUiIcon name="github" aria-hidden="true" />{' '}
                      {t('btnGithubSource')}
                    </a>
                  </Button>
                </div>
              </div>

              <div className="lg:col-span-4">
                <Card className="p-[20px]">
                  <div className="mb-[12px] text-[13px] font-bold tracking-[0.04em] text-fg-secondary uppercase">
                    {t('liveStatsHeader')}
                  </div>
                  <div className="grid grid-cols-2 gap-[14px]">
                    <div>
                      <div className="flex items-center gap-[6px] text-[13px] text-fg-secondary">
                        <RouteUiIcon
                          name="layers"
                          size={14}
                          aria-hidden="true"
                          className="shrink-0 text-ink-warning"
                        />
                        <span>{t('statMasterProducts')}</span>
                      </div>
                      <div className="rate-tabular text-[22px] font-bold text-ink-warning">
                        {formatNumber(stats.masterProductsCount, locale)}
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center gap-[6px] text-[13px] text-fg-secondary">
                        <RouteUiIcon
                          name="lightningChargeFill"
                          size={14}
                          aria-hidden="true"
                          className="shrink-0 text-ink-info"
                        />
                        <span>{t('statPriceObservations')}</span>
                      </div>
                      <div className="rate-tabular text-[22px] font-bold text-ink-info">
                        {formatNumber(stats.priceObservationsCount, locale)}
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center gap-[6px] text-[13px] text-fg-secondary">
                        <RouteUiIcon
                          name="shieldCheck"
                          size={14}
                          aria-hidden="true"
                          className="shrink-0 text-ink-success"
                        />
                        <span>{t('statAiFilteredReviews')}</span>
                      </div>
                      <div className="rate-tabular text-[22px] font-bold text-ink-success">
                        {formatNumber(stats.totalReviewsCount, locale)}
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center gap-[6px] text-[13px] text-fg-secondary">
                        <RouteUiIcon
                          name="shop"
                          size={14}
                          aria-hidden="true"
                          className="shrink-0 text-fg-primary"
                        />
                        <span>{t('statEcommerceMerchants')}</span>
                      </div>
                      <div className="rate-tabular text-[22px] font-bold text-fg-primary">
                        {formatNumber(stats.merchantsCount, locale)}
                      </div>
                    </div>
                  </div>
                </Card>
              </div>
            </div>
          </div>
        </section>

        {/* Interactive Playground Section */}
        <section className="bg-canvas py-[48px]!" id="playground">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mb-[24px]">
              <Badge variant="brand" className="mb-[8px]">
                {t('playgroundBadge')}
              </Badge>
              <h2 className="mb-[6px]! text-[24px]! leading-tight! font-bold! text-fg-primary!">
                {t('playgroundTitle')}
              </h2>
              <p className="mb-[0px]! max-w-[65ch] text-[15px] leading-[1.6]! text-fg-secondary!">
                {t.rich('playgroundSubtitle', {
                  code: (chunks) => (
                    <code className="rounded-[4px] bg-elevated px-[5px] py-[1px] font-mono text-[13px] text-ink-primary">
                      {chunks}
                    </code>
                  ),
                })}
              </p>
            </div>

            <LazyApiPlaygroundClient />
          </div>
        </section>

        {/* Rate Shopping MCP Server & /llms.txt Section */}
        <section
          className="border-t-[1px] border-solid border-border-subtle bg-surface py-[48px]!"
          id="mcp"
        >
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mb-[24px] grid grid-cols-1 items-start gap-[16px] lg:grid-cols-12">
              <div className="lg:col-span-8">
                <Badge variant="info" className="mb-[8px]">
                  {t('mcpBadge')}
                </Badge>
                <h2 className="mb-[6px]! text-[24px]! leading-tight! font-bold! text-fg-primary!">
                  {t('mcpTitle')}
                </h2>
                <p className="mb-[8px]! max-w-[65ch] text-[15px] leading-[1.6]! text-fg-secondary!">
                  {t('mcpSubtitle')}
                </p>
                <p className="mb-[0px]! max-w-[65ch] text-[13px] leading-[1.5]! text-fg-secondary!">
                  {t('mcpGuardNote')}
                </p>
                <div className="mt-[10px] flex flex-wrap items-center gap-[12px] text-[13px]">
                  <IntentLink
                    href="/mcp"
                    className="font-semibold text-ink-primary underline hover:text-brand-hover"
                  >
                    {policyCopy.mcpDedicatedGuideLabel}
                  </IntentLink>
                  <a
                    data-slot="link"
                    href="/.well-known/mcp/server-card.json"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-ink-info underline hover:text-brand-hover"
                  >
                    {policyCopy.mcpServerCardLabel}
                  </a>
                </div>
              </div>
              <div className="flex flex-wrap gap-[8px] lg:col-span-4 lg:justify-end">
                <Button
                  variant="outline-primary"
                  size="sm"
                  className="min-h-[44px] whitespace-nowrap sm:min-h-9"
                  asChild
                >
                  <a href="/llms.txt" target="_blank" rel="noopener noreferrer">
                    {t('mcpBtnLlmsTxt')}
                  </a>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-[44px] whitespace-nowrap sm:min-h-9"
                  asChild
                >
                  <a
                    href="/llms-full.txt"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    /llms-full.txt
                  </a>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-[44px] whitespace-nowrap sm:min-h-9"
                  asChild
                >
                  <a
                    href="/.well-known/mcp.json"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t('mcpBtnWellKnown')}
                  </a>
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-12">
              <div className="lg:col-span-7">
                <div className="mb-[12px]">
                  <h3 className="mb-[4px]! text-[18px]! font-bold! text-fg-primary!">
                    {t('mcpToolsHeading')}
                  </h3>
                  <p className="mb-[0px]! max-w-[65ch] text-[13px] leading-[1.5]! text-fg-secondary!">
                    {declutterCopy.mcpReadOnlySectionNote}
                  </p>
                </div>
                <div className="flex flex-col gap-[10px]">
                  {mcpToolGroups.map((group) => (
                    <details
                      key={group.id}
                      open={group.defaultOpen}
                      className="group rounded-[12px] border-[1px] border-solid border-border-subtle bg-elevated/40"
                    >
                      <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-[10px] px-[14px] py-[10px] text-[14px] font-semibold text-fg-primary select-none [&::-webkit-details-marker]:hidden">
                        <span className="flex min-w-0 items-center gap-[8px]">
                          <RouteUiIcon
                            name="arrowRight"
                            size={14}
                            aria-hidden="true"
                            className="shrink-0 text-fg-muted transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                          />
                          <span className="min-w-0 break-words">
                            {declutterCopy.mcpGroupLabels[group.id]}
                          </span>
                        </span>
                        <Badge variant="default" className="shrink-0">
                          {group.tools.length} {declutterCopy.countSuffixTools}
                        </Badge>
                      </summary>
                      <div className="flex flex-col gap-[8px] border-t-[1px] border-solid border-border-subtle p-[12px]">
                        {group.tools.map((toolKey) => (
                          <div
                            key={toolKey}
                            className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface px-[12px] py-[10px]"
                          >
                            <code className="block font-mono text-[13px] font-bold break-all text-ink-primary">
                              {toolKey}
                            </code>
                            <p className="mt-[4px] mb-[0px]! max-w-[65ch] text-[13px] leading-[1.5]! text-fg-secondary!">
                              {t(`mcpTools.${toolKey}`)}
                            </p>
                          </div>
                        ))}
                      </div>
                    </details>
                  ))}
                </div>
              </div>

              <div className="lg:col-span-5">
                <h3 className="mb-[12px]! text-[18px]! font-bold! text-fg-primary!">
                  {t('mcpConfigHeading')}
                </h3>
                <div className="flex flex-col gap-[12px]">
                  <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
                    <div
                      id="dev-snippet-mcp-client"
                      className="mb-[8px] text-[13px] font-semibold text-fg-secondary"
                    >
                      {t('mcpClientConfigLabel')}
                    </div>
                    <pre
                      role="region"
                      aria-labelledby="dev-snippet-mcp-client"
                      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                      tabIndex={0}
                      className="mb-[0px] overflow-x-auto rounded-[4px] font-mono text-[13px] whitespace-pre text-ink-info focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                    >
                      {MCP_CLIENT_CONFIG_SNIPPET}
                    </pre>
                  </div>
                  <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
                    <div
                      id="dev-snippet-mcp-curl"
                      className="mb-[8px] text-[13px] font-semibold text-fg-secondary"
                    >
                      {t('mcpCurlConfigLabel')}
                    </div>
                    <pre
                      role="region"
                      aria-labelledby="dev-snippet-mcp-curl"
                      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                      tabIndex={0}
                      className="mb-[0px] overflow-x-auto rounded-[4px] font-mono text-[13px] whitespace-pre text-ink-warning focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                    >
                      {MCP_JSON_RPC_CURL_SNIPPET}
                    </pre>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Commercial Data API & Freshness SLA (Early Access) */}
        <section
          id="commercial-api"
          aria-labelledby="developers-commercial-heading"
          className="border-t-[1px] border-solid border-border-subtle bg-surface py-[48px]! [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_560px]"
        >
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mb-[24px]">
              <Badge variant="warning" className="mb-[8px]">
                {t('commercialBadge')}
              </Badge>
              <h2
                id="developers-commercial-heading"
                className="mb-[6px]! text-[24px]! leading-tight! font-bold! text-fg-primary!"
              >
                {t('commercialTitle')}
              </h2>
              <p className="mb-[0px]! max-w-[65ch] text-[15px] leading-[1.6]! text-fg-secondary!">
                {t('commercialSubtitle')}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-[16px] lg:grid-cols-2">
              <Card className="flex h-full flex-col justify-between p-[24px]">
                <div>
                  <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[8px]">
                    <Badge variant="success">{t('commercialFreeBadge')}</Badge>
                    <code className="rounded-[4px] bg-elevated px-[8px] py-[2px] font-mono text-[12px] font-semibold text-ink-success">
                      {t('commercialFreePrice')}
                    </code>
                  </div>
                  <h3 className="mb-[6px]! text-[18px]! font-bold! text-fg-primary!">
                    {t('commercialFreeTitle')}
                  </h3>
                  <p className="mb-[14px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                    {t('commercialFreeDesc')}
                  </p>
                  <ul className="mb-[20px] flex list-disc flex-col gap-[8px] pl-[18px] text-[13px] leading-[1.5] text-fg-secondary">
                    <li>{t('commercialFreePoint1')}</li>
                    <li>{t('commercialFreePoint2')}</li>
                    <li>{t('commercialFreePoint3')}</li>
                    <li>{t('commercialFreePoint4')}</li>
                  </ul>
                </div>
                <div className="flex flex-wrap gap-[10px]">
                  <Button variant="outline" wrap asChild>
                    <a href="#playground">{t('commercialFreeCta')}</a>
                  </Button>
                </div>
              </Card>

              <Card className="flex h-full flex-col justify-between border-brand/40 p-[24px]">
                <div>
                  <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[8px]">
                    <Badge variant="brand">{t('commercialProBadge')}</Badge>
                    <code className="rounded-[4px] bg-elevated px-[8px] py-[2px] font-mono text-[12px] font-semibold text-ink-primary">
                      {t('commercialProPrice')}
                    </code>
                  </div>
                  <h3 className="mb-[6px]! text-[18px]! font-bold! text-fg-primary!">
                    {t('commercialProTitle')}
                  </h3>
                  <p className="mb-[14px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                    {t('commercialProDesc')}
                  </p>
                  <ul className="mb-[20px] flex list-disc flex-col gap-[8px] pl-[18px] text-[13px] leading-[1.5] text-fg-secondary">
                    <li>{t('commercialProPoint1')}</li>
                    <li>{t('commercialProPoint2')}</li>
                    <li>{t('commercialProPoint3')}</li>
                    <li>{t('commercialProPoint4')}</li>
                  </ul>
                </div>
                <div className="flex flex-wrap gap-[10px]">
                  <Button variant="primary" wrap asChild>
                    <a href="mailto:security@rate.vn?subject=Rate%20Commercial%20Data%20API%20Early%20Access">
                      {t('commercialProCtaEmail')}
                    </a>
                  </Button>
                  <Button variant="outline-primary" wrap asChild>
                    <IntentLink href="/contact-us">
                      {t('commercialProCtaContact')}
                    </IntentLink>
                  </Button>
                </div>
              </Card>
            </div>
          </div>
        </section>

        {/* API Versioning, Deprecation & Sunset Policy */}
        <section
          id="versioning-policy"
          className="border-t-[1px] border-solid border-border-subtle bg-canvas py-[48px]! [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_320px]"
        >
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mb-[18px]">
              <Badge variant="info" className="mb-[8px]">
                {policyCopy.badge}
              </Badge>
              <h2
                id="developers-versioning-heading"
                className="mb-[6px]! text-[24px]! leading-tight! font-bold! text-fg-primary!"
              >
                {policyCopy.heading}
              </h2>
              <p className="mb-[10px]! max-w-[65ch] text-[15px] leading-[1.6]! text-fg-secondary!">
                {policyCopy.subtitle}
              </p>
              <div className="flex flex-wrap items-center gap-[14px] text-[13px]">
                <a
                  data-slot="link"
                  href="https://github.com/DOS/Rate"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-ink-primary underline hover:text-brand-hover"
                >
                  {policyCopy.githubLinkLabel}
                </a>
                <IntentLink
                  href="/mcp"
                  className="font-semibold text-ink-info underline hover:text-brand-hover"
                >
                  {policyCopy.mcpDedicatedGuideLabel}
                </IntentLink>
                <a
                  data-slot="link"
                  href="/.well-known/mcp/server-card.json"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-fg-primary underline hover:text-brand-hover"
                >
                  {policyCopy.mcpServerCardLabel}
                </a>
                <a
                  data-slot="link"
                  href="/.well-known/ai-plugin.json"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-fg-primary underline hover:text-brand-hover"
                >
                  {policyCopy.aiPluginLabel}
                </a>
                <a
                  data-slot="link"
                  href="/.well-known/agent-card.json"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-fg-primary underline hover:text-brand-hover"
                >
                  {policyCopy.agentCardLabel}
                </a>
                <a
                  data-slot="link"
                  href="/llms-full.txt"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-fg-primary underline hover:text-brand-hover"
                >
                  {policyCopy.llmsFullLabel}
                </a>
              </div>
            </div>

            <details className="group rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface">
              <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-[8px] px-[16px] py-[10px] text-[14px] font-semibold text-fg-primary select-none [&::-webkit-details-marker]:hidden">
                <RouteUiIcon
                  name="arrowRight"
                  size={14}
                  aria-hidden="true"
                  className="shrink-0 text-fg-muted transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                />
                <span>{declutterCopy.versioningDetailsSummary}</span>
              </summary>
              <div className="grid grid-cols-1 gap-[16px] border-t-[1px] border-solid border-border-subtle p-[16px] lg:grid-cols-3">
                <Card className="h-full p-[20px]">
                  <h3 className="mb-[6px]! text-[17px]! font-bold! text-fg-primary!">
                    {policyCopy.stabilityTitle}
                  </h3>
                  <p className="mb-[0px]! max-w-[65ch] text-[13px] leading-[1.55]! text-fg-secondary!">
                    {policyCopy.stabilityBody}
                  </p>
                </Card>
                <Card className="h-full p-[20px]">
                  <h3 className="mb-[6px]! text-[17px]! font-bold! text-fg-primary!">
                    {policyCopy.sunsetTitle}
                  </h3>
                  <p className="mb-[0px]! max-w-[65ch] text-[13px] leading-[1.55]! text-fg-secondary!">
                    {policyCopy.sunsetBody}
                  </p>
                </Card>
                <Card className="h-full p-[20px]">
                  <h3 className="mb-[6px]! text-[17px]! font-bold! text-fg-primary!">
                    {policyCopy.rateLimitTitle}
                  </h3>
                  <p className="mb-[0px]! max-w-[65ch] text-[13px] leading-[1.55]! text-fg-secondary!">
                    {policyCopy.rateLimitBody}
                  </p>
                </Card>
              </div>
            </details>
          </div>
        </section>

        {/* Endpoint Reference Table */}
        <section className="border-t-[1px] border-b-[1px] border-solid border-border-subtle bg-surface py-[48px]! [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_760px]">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mb-[24px]">
              <Badge variant="success" className="mb-[8px]">
                {t('endpointsBadge')}
              </Badge>
              <h2
                id="developers-endpoints-heading"
                className="mb-[6px]! text-[24px]! leading-tight! font-bold! text-fg-primary!"
              >
                {t('endpointsTitle')}
              </h2>
              <p className="mb-[6px]! max-w-[65ch] text-[15px] leading-[1.6]! text-fg-secondary!">
                {t('endpointsSubtitle')}
              </p>
              <p className="mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                <a
                  data-slot="link"
                  href="https://api.rate.vn/v1/openapi.json"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-ink-primary underline hover:text-brand-hover"
                >
                  {t('endpointsFullReference')}
                </a>
              </p>
              <div className="mt-[8px] flex flex-wrap items-center gap-[8px] font-mono text-[12px] text-fg-secondary">
                <code className="rounded-[4px] bg-elevated px-[6px] py-[2px] text-ink-primary">
                  https://api.rate.vn/v1
                </code>
                <code className="rounded-[4px] bg-elevated px-[6px] py-[2px] text-fg-secondary">
                  https://rate.vn/api/v1/rate
                </code>
                <code className="rounded-[4px] bg-elevated px-[6px] py-[2px] text-ink-info">
                  https://mcp.rate.vn
                </code>
                <code className="rounded-[4px] bg-elevated px-[6px] py-[2px] text-fg-secondary">
                  https://rate.vn/mcp
                </code>
              </div>
            </div>

            <div className="flex flex-col gap-[12px]">
              {endpointGroups.map((group) => (
                <details
                  key={group.id}
                  open={group.defaultOpen}
                  className="group rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface"
                >
                  <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-[10px] px-[16px] py-[12px] text-[14px] font-semibold text-fg-primary select-none [&::-webkit-details-marker]:hidden">
                    <span className="flex min-w-0 items-center gap-[8px]">
                      <RouteUiIcon
                        name="arrowRight"
                        size={14}
                        aria-hidden="true"
                        className="shrink-0 text-fg-muted transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                      />
                      <span className="min-w-0 break-words">{group.label}</span>
                    </span>
                    <Badge variant="default" className="shrink-0">
                      {group.endpoints.length}{' '}
                      {declutterCopy.countSuffixEndpoints}
                    </Badge>
                  </summary>
                  <TableContainer
                    aria-labelledby={
                      group.defaultOpen
                        ? 'developers-endpoints-heading'
                        : undefined
                    }
                    aria-label={group.defaultOpen ? undefined : group.label}
                    stacked
                    className="border-t-[1px] border-solid border-border-subtle bg-surface"
                  >
                    <Table className="w-full text-left text-[13px] text-fg-primary max-[992px]:block min-[992px]:table-fixed">
                      {group.defaultOpen ? (
                        <TableCaption className="sr-only">
                          {t('endpointsTitle')}
                        </TableCaption>
                      ) : (
                        <TableCaption className="sr-only">
                          {group.label}
                        </TableCaption>
                      )}
                      <TableHeader>
                        <TableRow>
                          <TableHead
                            scope="col"
                            className="border-b-[1px] border-solid border-border-subtle bg-elevated px-[14px] py-[12px] text-[13px] font-semibold text-fg-primary min-[992px]:w-[10%]"
                          >
                            {t('thMethod')}
                          </TableHead>
                          <TableHead
                            scope="col"
                            className="border-b-[1px] border-solid border-border-subtle bg-elevated px-[14px] py-[12px] text-[13px] font-semibold text-fg-primary min-[992px]:w-[25%]"
                          >
                            {t('thPath')}
                          </TableHead>
                          <TableHead
                            scope="col"
                            className="border-b-[1px] border-solid border-border-subtle bg-elevated px-[14px] py-[12px] text-[13px] font-semibold text-fg-primary min-[992px]:w-[21%]"
                          >
                            {t('thQueryParams')}
                          </TableHead>
                          <TableHead
                            scope="col"
                            className="border-b-[1px] border-solid border-border-subtle bg-elevated px-[14px] py-[12px] text-[13px] font-semibold text-fg-primary min-[992px]:w-[26%]"
                          >
                            {t('thDescription')}
                          </TableHead>
                          <TableHead
                            scope="col"
                            className="border-b-[1px] border-solid border-border-subtle bg-elevated px-[14px] py-[12px] text-[13px] font-semibold text-fg-primary min-[992px]:w-[18%]"
                          >
                            {t('thCacheSecurity')}
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody className="max-[992px]:block">
                        {group.endpoints.map((ep) => (
                          <TableRow
                            key={`${ep.method} ${ep.path}`}
                            className="border-b-[1px] border-solid border-border-subtle transition-colors last:border-b-0 hover:bg-elevated/60"
                          >
                            <TableCell
                              data-label={t('thMethod')}
                              className="min-w-0 overflow-hidden px-[14px] py-[12px] align-top [overflow-wrap:anywhere] max-[992px]:text-left! max-[992px]:before:float-none! max-[992px]:before:mb-[4px]! max-[992px]:before:block! max-[992px]:before:text-fg-secondary! min-[992px]:overflow-visible"
                            >
                              <Badge
                                variant={
                                  ep.method === 'GET' ? 'info' : 'danger'
                                }
                                className="font-mono whitespace-nowrap"
                              >
                                {ep.method}
                              </Badge>
                            </TableCell>
                            <TableCell
                              data-label={t('thPath')}
                              className="min-w-0 overflow-hidden px-[14px] py-[12px] align-top font-mono text-[13px] font-bold [overflow-wrap:anywhere] break-all text-fg-primary max-[992px]:text-left! max-[992px]:before:float-none! max-[992px]:before:mb-[4px]! max-[992px]:before:block! max-[992px]:before:text-fg-secondary! min-[992px]:overflow-visible"
                            >
                              {ep.displayPath ?? ep.path}
                            </TableCell>
                            <TableCell
                              data-label={t('thQueryParams')}
                              className="min-w-0 overflow-hidden px-[14px] py-[12px] align-top font-mono text-[13px] [overflow-wrap:anywhere] break-words text-fg-secondary max-[992px]:text-left! max-[992px]:before:float-none! max-[992px]:before:mb-[4px]! max-[992px]:before:block! max-[992px]:before:text-fg-secondary! min-[992px]:overflow-visible"
                            >
                              {ep.queryParams}
                            </TableCell>
                            <TableCell
                              data-label={t('thDescription')}
                              className="min-w-0 overflow-hidden px-[14px] py-[12px] align-top text-[13px] [overflow-wrap:anywhere] text-fg-secondary max-[992px]:text-left! max-[992px]:before:float-none! max-[992px]:before:mb-[4px]! max-[992px]:before:block! max-[992px]:before:text-fg-secondary! min-[992px]:overflow-visible"
                            >
                              {ep.summary}
                            </TableCell>
                            <TableCell
                              data-label={t('thCacheSecurity')}
                              className="min-w-0 overflow-hidden px-[14px] py-[12px] align-top [overflow-wrap:anywhere] max-[992px]:text-left! max-[992px]:before:float-none! max-[992px]:before:mb-[4px]! max-[992px]:before:block! max-[992px]:before:text-fg-secondary! min-[992px]:overflow-visible"
                            >
                              <div className="text-[13px] font-semibold text-fg-primary">
                                {ep.auth}
                              </div>
                              <div className="font-mono text-[13px] [overflow-wrap:anywhere] break-words text-fg-muted">
                                {ep.cache}
                              </div>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </TableContainer>
                </details>
              ))}
            </div>
          </div>
        </section>

        {/* 10 Field Groups Zod Specification Reference */}
        <section className="bg-canvas py-[48px]! [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_240px]">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mb-[18px] grid grid-cols-1 items-end gap-[16px] lg:grid-cols-12">
              <div className="lg:col-span-8">
                <Badge variant="info" className="mb-[8px]">
                  {t('schemaBadge')}
                </Badge>
                <h2 className="mb-[6px]! text-[24px]! leading-tight! font-bold! text-fg-primary!">
                  {t('schemaTitle')}
                </h2>
                <p className="mb-[0px]! max-w-[65ch] text-[15px] leading-[1.6]! text-fg-secondary!">
                  {t('schemaDescPrefix')}{' '}
                  <code className="font-mono text-ink-primary">
                    specifications
                  </code>{' '}
                  (JSONB) {t('schemaDescMiddle')}{' '}
                  <code className="font-mono text-ink-primary">
                    rate.master_products
                  </code>{' '}
                  {t('schemaDescSuffix')}
                </p>
              </div>
              <div className="flex lg:col-span-4 lg:justify-end">
                <Button variant="outline-primary" wrap asChild>
                  <IntentLink href="/compare">
                    {t('btnCompareMatrix')}
                  </IntentLink>
                </Button>
              </div>
            </div>

            <details className="group rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface">
              <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-[10px] px-[16px] py-[10px] text-[14px] font-semibold text-fg-primary select-none [&::-webkit-details-marker]:hidden">
                <span className="flex min-w-0 items-center gap-[8px]">
                  <RouteUiIcon
                    name="arrowRight"
                    size={14}
                    aria-hidden="true"
                    className="shrink-0 text-fg-muted transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                  />
                  <span>{declutterCopy.schemaDetailsSummary}</span>
                </span>
                <Badge variant="default" className="shrink-0">
                  {TEN_FIELD_GROUPS.length} {declutterCopy.countSuffixGroups}
                </Badge>
              </summary>
              <div className="grid grid-cols-1 gap-[12px] border-t-[1px] border-solid border-border-subtle p-[16px] lg:grid-cols-2">
                {TEN_FIELD_GROUPS.map((group) => (
                  <Card key={group.key} className="h-full p-[16px]">
                    <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
                      <div className="flex flex-wrap items-center gap-[8px]">
                        <Badge variant="default">
                          {t('groupOrderBadge', { order: group.order })}
                        </Badge>
                        <span className="font-bold text-fg-primary">
                          {t(`groupTitles.${group.key}`)}
                        </span>
                      </div>
                      <code className="font-mono text-[13px] font-semibold break-all text-ink-primary">
                        specifications.{group.key}
                      </code>
                    </div>
                    <div className="font-mono text-[13px] break-words text-fg-secondary">
                      {t('standardFieldsPrefix')} {group.fields}
                    </div>
                  </Card>
                ))}
              </div>
            </details>
          </div>
        </section>

        {/* 4-Layer Architecture Overview */}
        <section className="border-t-[1px] border-solid border-border-subtle bg-surface py-[48px]! [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_220px]">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            <div className="mb-[18px] text-left sm:text-center">
              <Badge variant="brand" className="mb-[8px]">
                {t('layersBadge')}
              </Badge>
              <h2 className="mb-[0px]! text-[24px]! leading-tight! font-bold! text-fg-primary!">
                {t('layersTitle')}
              </h2>
            </div>

            <details className="group rounded-[12px] border-[1px] border-solid border-border-subtle bg-canvas">
              <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-[8px] px-[16px] py-[10px] text-[14px] font-semibold text-fg-primary select-none [&::-webkit-details-marker]:hidden">
                <RouteUiIcon
                  name="arrowRight"
                  size={14}
                  aria-hidden="true"
                  className="shrink-0 text-fg-muted transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                />
                <span>{declutterCopy.layersDetailsSummary}</span>
              </summary>
              <div className="grid grid-cols-1 gap-[16px] border-t-[1px] border-solid border-border-subtle p-[16px] md:grid-cols-2 lg:grid-cols-4">
                <Card className="h-full p-[20px]">
                  <RouteUiIcon
                    name="layers"
                    aria-hidden="true"
                    className="mb-[12px] text-[28px] text-ink-info"
                  />
                  <h3 className="mb-[6px]! text-[18px]! font-bold! text-fg-primary!">
                    {t('layer1Title')}
                  </h3>
                  <p className="mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                    {t('layer1DescPrefix')}{' '}
                    <code className="font-mono text-ink-primary">
                      React.cache()
                    </code>{' '}
                    {t('layer1DescSuffix')}
                  </p>
                </Card>
                <Card className="h-full p-[20px]">
                  <RouteUiIcon
                    name="cpu"
                    aria-hidden="true"
                    className="mb-[12px] text-[28px] text-ink-success"
                  />
                  <h3 className="mb-[6px]! text-[18px]! font-bold! text-fg-primary!">
                    {t('layer2Title')}
                  </h3>
                  <p className="mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                    {t('layer2DescPrefix')}{' '}
                    <code className="font-mono text-ink-primary">
                      ProductNormalizer
                    </code>
                    , {t('layer2DescMiddle1')}{' '}
                    <code className="font-mono text-ink-primary">
                      EntityMatcher
                    </code>
                    ,{' '}
                    <code className="font-mono text-ink-primary">
                      AiSpecEnricher
                    </code>{' '}
                    {t('layer2DescMiddle2')}{' '}
                    <code className="font-mono text-ink-primary">
                      AiReviewAnalyzer
                    </code>{' '}
                    {t('layer2DescSuffix')}
                  </p>
                </Card>
                <Card className="h-full p-[20px]">
                  <RouteUiIcon
                    name="shieldLock"
                    aria-hidden="true"
                    className="mb-[12px] text-[28px] text-ink-warning"
                  />
                  <h3 className="mb-[6px]! text-[18px]! font-bold! text-fg-primary!">
                    {t('layer3Title')}
                  </h3>
                  <p className="mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                    {t('layer3DescPrefix')}{' '}
                    <code className="font-mono text-ink-primary">
                      FOR UPDATE SKIP LOCKED
                    </code>{' '}
                    {t('layer3DescSuffix')}
                  </p>
                </Card>
                <Card className="h-full p-[20px]">
                  <RouteUiIcon
                    name="databaseCheck"
                    aria-hidden="true"
                    className="mb-[12px] text-[28px] text-ink-primary"
                  />
                  <h3 className="mb-[6px]! text-[18px]! font-bold! text-fg-primary!">
                    {t('layer4Title')}
                  </h3>
                  <p className="mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                    {t('layer4Desc')}
                  </p>
                </Card>
              </div>
            </details>
          </div>
        </section>
      </PageShell>
    </ClientMessages>
  );
}

import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import JsonLd from '@/components/seo/JsonLd';
import { IntentLink } from '@/components/elementary/IntentLink';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import LazyMcpPlaygroundClient from '@/components/mcp/LazyMcpPlaygroundClient';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  MCP_CANONICAL_ENDPOINT_URL,
  MCP_CANONICAL_PAGE_URL,
  MCP_CLAUDE_DIRECTORY_URL,
  MCP_COMPAT_ENDPOINT_URL,
  MCP_GLAMA_CONNECTOR_URL,
  MCP_OPENAPI_URL,
  MCP_PAGE_SAME_AS_URLS,
  MCP_REGISTRY_MANIFEST_URL,
  MCP_REGISTRY_NAME,
  MCP_REPOSITORY_URL,
  MCP_SERVER_TITLE,
} from '@/lib/mcp-registry-constants';
import { handleIsrPlatformStatsError } from '@/lib/isr-guards';
import { EMPTY_RATE_PLATFORM_STATS } from '@/lib/rate-api';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  SITE_URL,
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildSpeakableSpecification,
  defaultTwitterCard,
  pageOpenGraph,
} from '@/lib/seo';
import { getCachedRatePlatformStats } from '@/server/rate';
import {
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
} from '@/server/rate/mcp';
import PageShell from '../components/page-shell';

// Cached static/ISR documentation page (mirrored in src/lib/csp-routes.ts).
export const revalidate = 3600;

const CANONICAL_MCP_PAGE_URL = MCP_CANONICAL_PAGE_URL;
const CANONICAL_MCP_ENDPOINT = MCP_CANONICAL_ENDPOINT_URL;
const COMPAT_MCP_ENDPOINT = MCP_COMPAT_ENDPOINT_URL;
const OPENAPI_URL = MCP_OPENAPI_URL;
const GITHUB_ORG_URL = MCP_REPOSITORY_URL;
const REGISTRY_MANIFEST_URL = MCP_REGISTRY_MANIFEST_URL;
const CLAUDE_DIRECTORY_URL = MCP_CLAUDE_DIRECTORY_URL;
const GLAMA_CONNECTOR_URL = MCP_GLAMA_CONNECTOR_URL;

interface McpPageCopy {
  seoTitle: string;
  seoDescription: string;
  heroBadge: string;
  heroTitle: string;
  heroSubtitle: string;
  ctaServerCard: string;
  ctaDevelopers: string;
  ctaLlmsTxt: string;
  ctaGithub: string;
  endpointCardHeader: string;
  canonicalEndpointLabel: string;
  compatEndpointLabel: string;
  transportLabel: string;
  transportValue: string;
  authLabel: string;
  authValue: string;
  surfaceToolsLabel: string;
  surfaceResourcesLabel: string;
  surfaceResourceTemplatesLabel: string;
  surfacePromptsLabel: string;
  quickstartBadge: string;
  quickstartTitle: string;
  quickstartSubtitle: string;
  quickstartClaudeDirectoryTitle: string;
  quickstartClaudeDirectoryBody: string;
  quickstartClaudeDirectoryCta: string;
  quickstartGlamaDirectoryTitle: string;
  quickstartGlamaDirectoryBody: string;
  quickstartGlamaDirectoryCta: string;
  claudeDesktopCaption: string;
  cursorClaudeCodeCaption: string;
  chatgptCodexCaption: string;
  geminiCliCaption: string;
  curlCaption: string;
  toolsBadge: string;
  toolsTitle: string;
  toolsSubtitle: string;
  readOnlyBadge: string;
  originHighlightBadge: string;
  originHighlightTitle: string;
  originHighlightBody: string;
  discoveryBadge: string;
  discoveryTitle: string;
  discoverySubtitle: string;
  discoveryOpenApiLabel: string;
  discoveryServerCardLabel: string;
  discoveryRegistryManifestLabel: string;
  discoveryClaudeDirectoryLabel: string;
  discoveryGlamaDirectoryLabel: string;
  discoveryLegacyMcpLabel: string;
  discoveryAiPluginLabel: string;
  discoveryAgentCardLabel: string;
  discoveryLlmsLabel: string;
  discoveryLlmsFullLabel: string;
  discoveryDevelopersLabel: string;
  discoveryGithubLabel: string;
  breadcrumbAriaLabel: string;
  breadcrumbMcp: string;
}

const MCP_PAGE_COPY: Readonly<Record<SupportedRateLocale, McpPageCopy>> = {
  vi: {
    seoTitle: 'Rate MCP Server - Kết nối trợ lý AI qua Streamable HTTP | Rate',
    seoDescription:
      'Kết nối Rate MCP Server (https://mcp.rate.vn) miễn phí, chỉ đọc, không cần API key. Tra cứu giá thật trên 22 sàn TMĐT Việt Nam, đánh giá 5 sao đã lọc seeding, độ tin cậy cửa hàng và tối ưu giỏ hàng cho Claude, ChatGPT, Codex, Cursor và Gemini.',
    heroBadge: 'Model Context Protocol (SEP-1649)',
    heroTitle: 'Rate MCP Server',
    heroSubtitle:
      'Máy chủ MCP công khai, chỉ đọc và không yêu cầu xác thực của Rate. Cung cấp dữ liệu giá xác thực trên 22 sàn và nhà bán lẻ Việt Nam, đánh giá 5 sao đã kiểm duyệt seeding, độ tin cậy cửa hàng, kiểm tra đường dẫn niêm yết và tối ưu giỏ hàng đa cửa hàng.',
    ctaServerCard: 'Server Card (SEP-1649)',
    ctaDevelopers: 'Cổng Rate API',
    ctaLlmsTxt: '/llms.txt',
    ctaGithub: 'GitHub DOS/Rate',
    endpointCardHeader: 'Thông số kết nối chuẩn',
    canonicalEndpointLabel: 'Endpoint chính (Streamable HTTP)',
    compatEndpointLabel: 'Alias tương thích',
    transportLabel: 'Giao thức',
    transportValue: 'Streamable HTTP (JSON-RPC 2.0)',
    authLabel: 'Xác thực',
    authValue: 'Không yêu cầu (Công khai, chỉ đọc)',
    surfaceToolsLabel: 'Công cụ chỉ đọc',
    surfaceResourcesLabel: 'Tài nguyên tĩnh',
    surfaceResourceTemplatesLabel: 'Mẫu tài nguyên',
    surfacePromptsLabel: 'Prompt mẫu',
    quickstartBadge: 'Cấu hình nhanh',
    quickstartTitle: 'Kết nối trong 30 giây cho mọi trợ lý AI',
    quickstartSubtitle:
      'Sao chép cấu hình phù hợp với ứng dụng bạn dùng. Mọi công cụ đều chỉ đọc, trả về nguồn trích dẫn rate.vn và điểm hiển thị chuẩn thang 5 sao.',
    quickstartClaudeDirectoryTitle:
      'Claude Connectors Directory (Cài đặt 1 chạm)',
    quickstartClaudeDirectoryBody: `Kết nối trực tiếp trên Claude.ai không cần cấu hình JSON hay đăng nhập (${MCP_TOOL_DEFINITIONS.length} công cụ chỉ đọc, đã được Anthropic quét kiểm tra).`,
    quickstartClaudeDirectoryCta: 'Mở trên Claude.ai',
    quickstartGlamaDirectoryTitle:
      'Glama MCP Directory (Chính chủ đã xác minh)',
    quickstartGlamaDirectoryBody:
      'Theo dõi trạng thái hoạt động, chất lượng mô tả công cụ và kết nối nhanh qua danh bạ Glama MCP.',
    quickstartGlamaDirectoryCta: 'Xem trên Glama',
    claudeDesktopCaption: 'Claude Desktop (claude_desktop_config.json)',
    cursorClaudeCodeCaption:
      'Cursor & Claude Code (.cursor/mcp.json hoặc .mcp.json)',
    chatgptCodexCaption: 'ChatGPT Connectors & OpenAI Codex CLI',
    geminiCliCaption: 'Gemini CLI (~/.gemini/settings.json)',
    curlCaption: 'Kiểm tra trực tiếp bằng Streamable HTTP JSON-RPC 2.0 (cURL)',
    toolsBadge: 'Danh mục công cụ chỉ đọc',
    toolsTitle: 'Công cụ MCP cho mua sắm thông minh & kiểm chứng độ tin cậy',
    toolsSubtitle:
      'Toàn bộ công cụ được đánh dấu readOnlyHint: true, không phát sinh tác dụng phụ và hỗ trợ lọc giá thật, so sánh thông số, kiểm tra cửa hàng và tối ưu giỏ hàng.',
    readOnlyBadge: 'Chỉ đọc',
    originHighlightBadge: 'Xác minh nguồn gốc & GTIN',
    originHighlightTitle: 'verify_product_origin - Kiểm tra mã vạch & xuất xứ',
    originHighlightBody:
      'Hỗ trợ xác minh mã vạch GTIN/EAN/UPC, xuất xứ công bố và bằng chứng DOS Chain không lưu PII (tự động từ chối IMEI/serial cá nhân) kèm đường dẫn trích dẫn chính thức trên rate.vn.',
    discoveryBadge: 'Tiêu chuẩn khám phá tác nhân AI',
    discoveryTitle: 'Liên kết chuẩn cho crawler & AI agent',
    discoverySubtitle:
      'Rate công bố đầy đủ các tệp chuẩn SEP-1649, Official MCP Registry (server.json), RFC 9727 api-catalog, OpenAPI 3.1.0 và llms.txt để trợ lý AI tự động phát hiện và tích hợp.',
    discoveryOpenApiLabel: 'Tài liệu OpenAPI 3.1.0 (REST API v1)',
    discoveryServerCardLabel: 'MCP Server Card chuẩn SEP-1649',
    discoveryRegistryManifestLabel:
      'Manifest Official MCP Registry (server.json)',
    discoveryClaudeDirectoryLabel:
      'Claude Connectors Directory (Cài đặt 1 chạm)',
    discoveryGlamaDirectoryLabel:
      'Danh bạ Glama MCP (Connector chính chủ đã xác minh)',
    discoveryLegacyMcpLabel: 'Mô tả MCP tương thích ngược',
    discoveryAiPluginLabel: 'Manifest AI Plugin (ai-plugin.json)',
    discoveryAgentCardLabel: 'Thẻ Agent Card chỉ đọc (agent-card.json)',
    discoveryLlmsLabel: 'Hướng dẫn ngắn gọn cho LLM',
    discoveryLlmsFullLabel: 'Tài liệu đầy đủ cho LLM (/llms-full.txt)',
    discoveryDevelopersLabel: 'Cổng tài liệu Rate API & Playground',
    discoveryGithubLabel: 'Mã nguồn mở Open-Core trên GitHub',
    breadcrumbAriaLabel: 'Đường dẫn',
    breadcrumbMcp: 'MCP Server',
  },
  en: {
    seoTitle:
      'Rate MCP Server - Streamable HTTP Shopping & Trust Intelligence | Rate',
    seoDescription:
      'Connect to the public, read-only Rate MCP Server (https://mcp.rate.vn) with zero authentication. Access verified prices across 22 Vietnamese retailers, 5-star AI-audited reviews, merchant trust scores, and multi-store cart optimization for Claude, ChatGPT, Codex, Cursor, and Gemini.',
    heroBadge: 'Model Context Protocol (SEP-1649)',
    heroTitle: 'Rate MCP Server',
    heroSubtitle:
      'Public, read-only, zero-auth Model Context Protocol server for Vietnam shopping and trust intelligence. Ground AI assistants in verified prices across 22 marketplaces and retailers, 5-star AI-audited reviews, merchant risk scores, listing URL audits, and multi-store combo cart optimization.',
    ctaServerCard: 'Server Card (SEP-1649)',
    ctaDevelopers: 'Rate API Portal',
    ctaLlmsTxt: '/llms.txt',
    ctaGithub: 'GitHub DOS/Rate',
    endpointCardHeader: 'Canonical Connection Profile',
    canonicalEndpointLabel: 'Canonical Endpoint (Streamable HTTP)',
    compatEndpointLabel: 'Compatibility Aliases',
    transportLabel: 'Transport',
    transportValue: 'Streamable HTTP (JSON-RPC 2.0)',
    authLabel: 'Authentication',
    authValue: 'None required (Public, read-only)',
    surfaceToolsLabel: 'Read-only tools',
    surfaceResourcesLabel: 'Static resources',
    surfaceResourceTemplatesLabel: 'Resource templates',
    surfacePromptsLabel: 'Workflow prompts',
    quickstartBadge: 'Quickstart Setup',
    quickstartTitle: 'Connect any AI client in 30 seconds',
    quickstartSubtitle:
      'Pick the snippet for your client. Every tool is stateless and read-only, returns canonical rate.vn citation URLs, and expresses ratings strictly on the 5-star scale.',
    quickstartClaudeDirectoryTitle:
      'Claude Connectors Directory (1-Click Install)',
    quickstartClaudeDirectoryBody: `Install directly on Claude.ai with zero JSON setup and no sign-in required (${MCP_TOOL_DEFINITIONS.length} read-only tools, scanned by Anthropic).`,
    quickstartClaudeDirectoryCta: 'Open on Claude.ai',
    quickstartGlamaDirectoryTitle: 'Glama MCP Directory (Verified First-Party)',
    quickstartGlamaDirectoryBody:
      'Inspect live endpoint health, tool definition quality, and connector metadata on the Glama MCP directory.',
    quickstartGlamaDirectoryCta: 'View on Glama',
    claudeDesktopCaption: 'Claude Desktop (claude_desktop_config.json)',
    cursorClaudeCodeCaption:
      'Cursor & Claude Code (.cursor/mcp.json or .mcp.json)',
    chatgptCodexCaption: 'ChatGPT Connectors & OpenAI Codex CLI',
    geminiCliCaption: 'Gemini CLI (~/.gemini/settings.json)',
    curlCaption: 'Direct Streamable HTTP JSON-RPC 2.0 probe (cURL)',
    toolsBadge: 'Read-Only Tool Catalog',
    toolsTitle: 'MCP tools for verified shopping & trust intelligence',
    toolsSubtitle:
      'All tools declare readOnlyHint: true and safe bounded outputs for verified catalog search, fake-discount audits, merchant trust checks, and multi-store cart optimization.',
    readOnlyBadge: 'Read-only',
    originHighlightBadge: 'Origin & GTIN Verification',
    originHighlightTitle: 'verify_product_origin - Barcode & Origin Proof',
    originHighlightBody:
      'Verify GTIN/EAN/UPC barcodes, declared country of origin, regulatory registrations, and DOS Chain attestation evidence with Zero-PII enforcement (rejects personal IMEI/serials) and canonical rate.vn citations.',
    discoveryBadge: 'AI Agent Discovery Standards',
    discoveryTitle: 'Machine-readable endpoints & documentation',
    discoverySubtitle:
      'Rate publishes SEP-1649 Server Card, Official MCP Registry server.json, RFC 9727 api-catalog, OpenAPI 3.1.0, and llms.txt discovery surfaces for zero-friction agent integration.',
    discoveryOpenApiLabel: 'OpenAPI 3.1.0 Specification (REST API v1)',
    discoveryServerCardLabel: 'SEP-1649 MCP Server Card',
    discoveryRegistryManifestLabel:
      'Official MCP Registry Manifest (server.json)',
    discoveryClaudeDirectoryLabel:
      'Claude Connectors Directory (1-Click Install)',
    discoveryGlamaDirectoryLabel:
      'Glama MCP Directory (Verified First-Party Connector)',
    discoveryLegacyMcpLabel: 'Legacy MCP Discovery Descriptor',
    discoveryAiPluginLabel: 'AI Plugin Manifest (ai-plugin.json)',
    discoveryAgentCardLabel: 'Read-only Agent Card (agent-card.json)',
    discoveryLlmsLabel: 'Concise AI Agent Guide (/llms.txt)',
    discoveryLlmsFullLabel: 'Full AI Agent Guide (/llms-full.txt)',
    discoveryDevelopersLabel: 'Rate API Portal & Interactive Playground',
    discoveryGithubLabel: 'Open-Core Source Code on GitHub',
    breadcrumbAriaLabel: 'Breadcrumb',
    breadcrumbMcp: 'MCP Server',
  },
};

type McpToolGroupId =
  'catalog_price' | 'reviews_trust' | 'compare_deals' | 'business_places';

const MCP_TOOL_GROUP_NAMES: Readonly<
  Record<McpToolGroupId, readonly string[]>
> = {
  catalog_price: [
    'search_verified_catalog',
    'get_22_store_offers_and_price_truth',
    'get_price_history_summary',
    'calculate_effective_price',
    'optimize_combo_cart',
    'advise_buy_or_wait',
  ],
  reviews_trust: [
    'get_item_review_highlights',
    'get_merchant_trust_profile',
    'get_reviewer_profile',
    'audit_listing_url',
    'verify_product_origin',
  ],
  compare_deals: [
    'compare_devices_by_use_case',
    'get_genuine_deals',
    'get_category_leaderboard',
    'get_item_relations',
    'match_shopping_intent',
  ],
  business_places: [
    'search_verified_businesses',
    'get_business_profile',
    'get_chain_branches',
    'get_place_location_facets',
    'get_bank_type_facets',
  ],
};

interface McpDeclutterCopy {
  readonly moreClientsSummary: string;
  readonly readOnlySectionNote: string;
  readonly toolGroupLabels: Readonly<Record<McpToolGroupId, string>>;
  readonly toolCountSuffix: string;
  readonly discoveryDetailsSummary: string;
}

const MCP_DECLUTTER_COPY: Readonly<
  Record<SupportedRateLocale, McpDeclutterCopy>
> = {
  vi: {
    moreClientsSummary:
      'Cấu hình khác: Claude Desktop, ChatGPT/Codex, Gemini CLI & cURL',
    readOnlySectionNote: `Tất cả ${MCP_TOOL_DEFINITIONS.length} công cụ chỉ đọc (Read-only, readOnlyHint: true) và trả về nguồn trích dẫn rate.vn.`,
    toolGroupLabels: {
      catalog_price: 'Danh mục & Giá thật',
      reviews_trust: 'Đánh giá & Độ tin cậy',
      compare_deals: 'So sánh & Deal thật',
      business_places: 'Doanh nghiệp & Địa điểm',
    },
    toolCountSuffix: 'công cụ',
    discoveryDetailsSummary:
      'Xem đầy đủ 12 liên kết chuẩn khám phá (OpenAPI, SEP-1649, registry, llms.txt)',
  },
  en: {
    moreClientsSummary:
      'More clients: Claude Desktop, ChatGPT/Codex, Gemini CLI & cURL',
    readOnlySectionNote: `All ${MCP_TOOL_DEFINITIONS.length} tools are read-only (readOnlyHint: true) and return canonical rate.vn citation URLs.`,
    toolGroupLabels: {
      catalog_price: 'Catalog & Price Truth',
      reviews_trust: 'Reviews & Trust',
      compare_deals: 'Compare & Genuine Deals',
      business_places: 'Business & Places',
    },
    toolCountSuffix: 'tools',
    discoveryDetailsSummary:
      'Show all 12 discovery & standards links (OpenAPI, SEP-1649, registry, llms.txt)',
  },
};

const CLAUDE_DESKTOP_SNIPPET = JSON.stringify(
  {
    mcpServers: {
      'rate-vn': {
        command: 'npx',
        args: ['-y', 'mcp-remote', CANONICAL_MCP_ENDPOINT],
      },
    },
  },
  null,
  2
);

const CURSOR_CLAUDE_CODE_SNIPPET = JSON.stringify(
  {
    mcpServers: {
      'rate-vn': {
        type: 'streamable-http',
        url: CANONICAL_MCP_ENDPOINT,
      },
    },
  },
  null,
  2
);

const CHATGPT_CODEX_SNIPPET = [
  '# OpenAI Codex CLI',
  `codex mcp add rate-vn --url ${CANONICAL_MCP_ENDPOINT}`,
  '',
  '# ChatGPT MCP Connector URL',
  `# Name: Rate MCP Server`,
  `# Server URL: ${CANONICAL_MCP_ENDPOINT}`,
  '# Authentication: No authentication required (read-only)',
].join('\n');

const GEMINI_CLI_SNIPPET = JSON.stringify(
  {
    mcpServers: {
      'rate-vn': {
        httpUrl: CANONICAL_MCP_ENDPOINT,
      },
    },
  },
  null,
  2
);

const CURL_PROBE_SNIPPET = [
  '# Discover available tools via Streamable HTTP JSON-RPC 2.0',
  `curl -sS -X POST '${CANONICAL_MCP_ENDPOINT}' \\`,
  "  -H 'Content-Type: application/json' \\",
  "  -H 'Accept: application/json, text/event-stream' \\",
  '  --data-raw \'{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}\'',
].join('\n');

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const lang = normalizeRateLocale(locale);
  const copy = MCP_PAGE_COPY[lang];
  const openGraph = {
    ...pageOpenGraph(lang, CANONICAL_MCP_PAGE_URL),
    title: copy.seoTitle,
    description: copy.seoDescription,
  };

  return {
    title: copy.seoTitle,
    description: copy.seoDescription,
    alternates: {
      canonical: CANONICAL_MCP_PAGE_URL,
    },
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title: copy.seoTitle,
      description: copy.seoDescription,
    },
  };
}

function buildMcpPageJsonLd(
  lang: SupportedRateLocale,
  copy: McpPageCopy,
  homeLabel: string
) {
  const speakable = buildSpeakableSpecification([
    'h1',
    '[data-testid="mcp-hero-subtitle"]',
  ]);
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        '@id': `${CANONICAL_MCP_PAGE_URL}#breadcrumb`,
        itemListElement: [
          {
            '@type': 'ListItem',
            position: 1,
            name: homeLabel,
            item: SITE_URL,
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: copy.breadcrumbMcp,
            item: CANONICAL_MCP_PAGE_URL,
          },
        ],
      },
      {
        '@type': 'WebPage',
        '@id': `${CANONICAL_MCP_PAGE_URL}#webpage`,
        url: CANONICAL_MCP_PAGE_URL,
        name: copy.seoTitle,
        description: copy.seoDescription,
        inLanguage: lang,
        isPartOf: buildRateWebSiteRef(),
        publisher: buildRateOrganizationRef(),
        breadcrumb: { '@id': `${CANONICAL_MCP_PAGE_URL}#breadcrumb` },
        mainEntity: { '@id': `${CANONICAL_MCP_PAGE_URL}#mcp-server` },
        ...(speakable ? { speakable } : {}),
      },
      {
        '@type': 'WebAPI',
        '@id': `${CANONICAL_MCP_PAGE_URL}#mcp-server`,
        identifier: MCP_REGISTRY_NAME,
        name: MCP_SERVER_TITLE,
        description: copy.seoDescription,
        url: CANONICAL_MCP_ENDPOINT,
        documentation: CANONICAL_MCP_PAGE_URL,
        sameAs: [...new Set(MCP_PAGE_SAME_AS_URLS)],
        provider: buildRateOrganizationRef(),
        termsOfService: `${SITE_URL}/terms`,
      },
    ],
  };
}

export default async function McpServerPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);
  const lang = normalizeRateLocale(locale);
  const copy = MCP_PAGE_COPY[lang];
  const declutterCopy = MCP_DECLUTTER_COPY[lang];

  const [stats, tNav] = await Promise.all([
    getCachedRatePlatformStats().catch((error: unknown) =>
      handleIsrPlatformStatsError(
        'mcp platform stats',
        error,
        EMPTY_RATE_PLATFORM_STATS
      )
    ),
    getTranslations({ locale: lang, namespace: 'rate.nav' }),
  ]);

  const populatedCategorySlugs = stats.categoriesWithCounts
    .filter((cat) => cat.productCount > 0)
    .map((cat) => cat.slug);

  const hasOriginToolRegistered = MCP_TOOL_DEFINITIONS.some(
    (tool) => (tool.name as string) === 'verify_product_origin'
  );

  const groupedToolNames = new Set<string>(
    Object.values(MCP_TOOL_GROUP_NAMES).flat()
  );
  const unmappedTools = MCP_TOOL_DEFINITIONS.filter(
    (tool) => !groupedToolNames.has(tool.name)
  );
  const toolGroups = (
    [
      'catalog_price',
      'reviews_trust',
      'compare_deals',
      'business_places',
    ] as const
  ).map((id) => {
    const names = new Set<string>(MCP_TOOL_GROUP_NAMES[id]);
    const tools = MCP_TOOL_DEFINITIONS.filter((tool) => names.has(tool.name));
    if (id === 'catalog_price' && unmappedTools.length > 0) {
      return { id, tools: [...tools, ...unmappedTools] };
    }
    return { id, tools };
  });

  const surfaceSummaryItems = [
    {
      key: 'tools',
      label: copy.surfaceToolsLabel,
      count: MCP_TOOL_DEFINITIONS.length,
    },
    {
      key: 'resources',
      label: copy.surfaceResourcesLabel,
      count: MCP_RESOURCE_DEFINITIONS.length,
    },
    {
      key: 'resource-templates',
      label: copy.surfaceResourceTemplatesLabel,
      count: MCP_RESOURCE_TEMPLATE_DEFINITIONS.length,
    },
    {
      key: 'prompts',
      label: copy.surfacePromptsLabel,
      count: MCP_PROMPT_DEFINITIONS.length,
    },
  ] as const;

  return (
    <PageShell locale={locale} populatedCategorySlugs={populatedCategorySlugs}>
      <ScrollReadingProgress />
      <JsonLd data={buildMcpPageJsonLd(lang, copy, tNav('home'))} />

      {/* Hero Section */}
      <section className="border-b-[1px] border-solid border-border-subtle bg-elevated py-[48px]! text-fg-primary">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <nav
            aria-label={copy.breadcrumbAriaLabel}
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
              <li aria-current="page" className="font-semibold text-fg-primary">
                {copy.breadcrumbMcp}
              </li>
            </ol>
          </nav>
          <div className="grid grid-cols-1 items-start gap-[24px] lg:grid-cols-12">
            <div className="lg:col-span-8">
              <Badge variant="brand" className="mb-[12px] px-[12px] py-[4px]">
                <RouteUiIcon
                  name="codeSquare"
                  aria-hidden="true"
                  className="text-ink-primary"
                />
                <span>{copy.heroBadge}</span>
              </Badge>
              <h1 className="mb-[12px]! text-[clamp(1.75rem,3vw,2.5rem)]! leading-[1.15]! font-bold! tracking-[-0.02em] text-fg-primary!">
                {copy.heroTitle}
              </h1>
              <p
                data-testid="mcp-hero-subtitle"
                className="mb-[20px]! max-w-[65ch] text-[17px] leading-[1.6]! text-fg-secondary!"
              >
                {copy.heroSubtitle}
              </p>
              <div className="flex flex-wrap items-center gap-[8px]">
                <Button
                  variant="primary"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  asChild
                >
                  <a
                    href="/.well-known/mcp/server-card.json"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {copy.ctaServerCard}
                  </a>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  asChild
                >
                  <IntentLink href="/developers">
                    {copy.ctaDevelopers}
                  </IntentLink>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  asChild
                >
                  <a href="/llms.txt" target="_blank" rel="noopener noreferrer">
                    {copy.ctaLlmsTxt}
                  </a>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  asChild
                >
                  <a
                    href={GITHUB_ORG_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <RouteUiIcon name="github" aria-hidden="true" />{' '}
                    {copy.ctaGithub}
                  </a>
                </Button>
              </div>
            </div>

            <div className="lg:col-span-4">
              <Card className="p-[20px]">
                <h2 className="mb-[12px]! text-[13px]! font-bold! tracking-[0.04em] text-fg-secondary! uppercase">
                  {copy.endpointCardHeader}
                </h2>
                <dl className="flex flex-col gap-[10px] text-[13px]">
                  <div>
                    <dt className="text-fg-secondary">
                      {copy.canonicalEndpointLabel}
                    </dt>
                    <dd className="mt-[2px] font-mono font-bold break-all text-ink-primary">
                      <code>{CANONICAL_MCP_ENDPOINT}</code>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-fg-secondary">
                      {copy.compatEndpointLabel}
                    </dt>
                    <dd className="mt-[2px] flex flex-col gap-[2px] font-mono text-[12px] break-all text-fg-primary">
                      <code>{COMPAT_MCP_ENDPOINT}</code>
                      <code>POST {CANONICAL_MCP_PAGE_URL}</code>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-fg-secondary">{copy.transportLabel}</dt>
                    <dd className="mt-[2px] font-semibold text-fg-primary">
                      {copy.transportValue}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-fg-secondary">{copy.authLabel}</dt>
                    <dd className="mt-[2px] font-semibold text-ink-success">
                      {copy.authValue}
                    </dd>
                  </div>
                </dl>
              </Card>
            </div>
          </div>

          <dl
            data-testid="mcp-surface-summary"
            className="m-0 mt-[20px] grid grid-cols-2 gap-[8px] sm:grid-cols-4 sm:gap-[10px]"
          >
            {surfaceSummaryItems.map((item) => (
              <div
                key={item.key}
                className="flex min-w-0 items-center justify-between gap-[8px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[8px]"
              >
                <dt className="truncate text-[12px] leading-[1.3] font-medium text-fg-secondary">
                  {item.label}
                </dt>
                <dd className="rate-tabular m-0 shrink-0 text-[16px] leading-[1.2] font-bold text-fg-primary">
                  {item.count}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* Interactive MCP Playground */}
      <section
        id="playground"
        className="border-b-[1px] border-solid border-border-subtle bg-canvas py-[40px]!"
      >
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <LazyMcpPlaygroundClient locale={lang} />
        </div>
      </section>

      {/* Quickstart Client Snippets */}
      <section
        id="quickstart"
        className="bg-canvas py-[48px]! [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_560px]"
      >
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="mb-[24px]">
            <Badge variant="info" className="mb-[8px]">
              {copy.quickstartBadge}
            </Badge>
            <h2 className="mb-[6px]! text-[24px]! leading-tight! font-bold! text-fg-primary!">
              {copy.quickstartTitle}
            </h2>
            <p className="mb-[0px]! max-w-[65ch] text-[15px] leading-[1.6]! text-fg-secondary!">
              {copy.quickstartSubtitle}
            </p>
          </div>

          <div className="mb-[16px] grid grid-cols-1 gap-[16px] lg:grid-cols-2">
            <Card className="flex flex-col justify-between gap-[12px] border-brand/40 p-[18px]">
              <div>
                <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                  claude.ai/directory/rate-vn
                </div>
                <h3 className="mb-[6px]! text-[16px]! font-bold! text-fg-primary!">
                  {copy.quickstartClaudeDirectoryTitle}
                </h3>
                <p className="mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                  {copy.quickstartClaudeDirectoryBody}
                </p>
              </div>
              <div>
                <Button
                  variant="primary"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  asChild
                >
                  <a
                    href={CLAUDE_DIRECTORY_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {copy.quickstartClaudeDirectoryCta}
                  </a>
                </Button>
              </div>
            </Card>

            <Card className="flex flex-col justify-between gap-[12px] p-[18px]">
              <div>
                <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                  glama.ai/mcp/connectors/{MCP_REGISTRY_NAME}
                </div>
                <h3 className="mb-[6px]! text-[16px]! font-bold! text-fg-primary!">
                  {copy.quickstartGlamaDirectoryTitle}
                </h3>
                <p className="mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
                  {copy.quickstartGlamaDirectoryBody}
                </p>
              </div>
              <div>
                <Button
                  variant="outline"
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  asChild
                >
                  <a
                    href={GLAMA_CONNECTOR_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {copy.quickstartGlamaDirectoryCta}
                  </a>
                </Button>
              </div>
            </Card>
          </div>

          <figure className="m-0 mb-[16px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
            <figcaption
              id="mcp-snippet-cursor"
              className="mb-[8px] text-[13px] font-semibold text-fg-primary"
            >
              {copy.cursorClaudeCodeCaption}
            </figcaption>
            <pre
              role="region"
              aria-labelledby="mcp-snippet-cursor"
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
              tabIndex={0}
              className="mb-[0px] overflow-x-auto rounded-[4px] font-mono text-[13px] whitespace-pre text-ink-info focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
            >
              <code>{CURSOR_CLAUDE_CODE_SNIPPET}</code>
            </pre>
          </figure>

          <details className="group rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-[8px] px-[16px] py-[10px] text-[14px] font-semibold text-fg-primary select-none [&::-webkit-details-marker]:hidden">
              <RouteUiIcon
                name="arrowRight"
                size={14}
                aria-hidden="true"
                className="shrink-0 text-fg-muted transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
              />
              <span>{declutterCopy.moreClientsSummary}</span>
            </summary>
            <div className="flex flex-col gap-[16px] border-t-[1px] border-solid border-border-subtle p-[16px]">
              <div className="grid grid-cols-1 gap-[16px] lg:grid-cols-2">
                <figure className="m-0 rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
                  <figcaption
                    id="mcp-snippet-claude-desktop"
                    className="mb-[8px] text-[13px] font-semibold text-fg-primary"
                  >
                    {copy.claudeDesktopCaption}
                  </figcaption>
                  <pre
                    role="region"
                    aria-labelledby="mcp-snippet-claude-desktop"
                    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                    tabIndex={0}
                    className="mb-[0px] overflow-x-auto rounded-[4px] font-mono text-[13px] whitespace-pre text-ink-info focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                  >
                    <code>{CLAUDE_DESKTOP_SNIPPET}</code>
                  </pre>
                </figure>

                <figure className="m-0 rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
                  <figcaption
                    id="mcp-snippet-codex"
                    className="mb-[8px] text-[13px] font-semibold text-fg-primary"
                  >
                    {copy.chatgptCodexCaption}
                  </figcaption>
                  <pre
                    role="region"
                    aria-labelledby="mcp-snippet-codex"
                    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                    tabIndex={0}
                    className="mb-[0px] overflow-x-auto rounded-[4px] font-mono text-[13px] whitespace-pre text-ink-warning focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                  >
                    <code>{CHATGPT_CODEX_SNIPPET}</code>
                  </pre>
                </figure>

                <figure className="m-0 rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
                  <figcaption
                    id="mcp-snippet-gemini"
                    className="mb-[8px] text-[13px] font-semibold text-fg-primary"
                  >
                    {copy.geminiCliCaption}
                  </figcaption>
                  <pre
                    role="region"
                    aria-labelledby="mcp-snippet-gemini"
                    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                    tabIndex={0}
                    className="mb-[0px] overflow-x-auto rounded-[4px] font-mono text-[13px] whitespace-pre text-ink-info focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                  >
                    <code>{GEMINI_CLI_SNIPPET}</code>
                  </pre>
                </figure>
              </div>

              <figure className="m-0 rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]">
                <figcaption
                  id="mcp-snippet-curl"
                  className="mb-[8px] text-[13px] font-semibold text-fg-primary"
                >
                  {copy.curlCaption}
                </figcaption>
                <pre
                  role="region"
                  aria-labelledby="mcp-snippet-curl"
                  // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                  tabIndex={0}
                  className="mb-[0px] overflow-x-auto rounded-[4px] font-mono text-[13px] whitespace-pre text-ink-warning focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
                >
                  <code>{CURL_PROBE_SNIPPET}</code>
                </pre>
              </figure>
            </div>
          </details>
        </div>
      </section>

      {/* Read-only Tool Catalog */}
      <section
        id="tools"
        className="border-t-[1px] border-solid border-border-subtle bg-surface py-[48px]! [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_460px]"
      >
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="mb-[20px]">
            <Badge variant="success" className="mb-[8px]">
              {copy.toolsBadge}
            </Badge>
            <h2 className="mb-[6px]! text-[24px]! leading-tight! font-bold! text-fg-primary!">
              {copy.toolsTitle}
            </h2>
            <p className="mb-[6px]! max-w-[65ch] text-[15px] leading-[1.6]! text-fg-secondary!">
              {copy.toolsSubtitle}
            </p>
            <p className="mb-[0px]! max-w-[65ch] text-[13px] leading-[1.5]! font-medium text-fg-secondary!">
              {declutterCopy.readOnlySectionNote}
            </p>
          </div>

          {hasOriginToolRegistered && (
            <Card className="mb-[16px] border-brand/40 p-[18px]">
              <div className="mb-[6px] flex flex-wrap items-center justify-between gap-[8px]">
                <Badge variant="brand">{copy.originHighlightBadge}</Badge>
              </div>
              <h3 className="mb-[4px]! text-[16px]! font-bold! text-fg-primary!">
                <code className="font-mono text-ink-primary">
                  verify_product_origin
                </code>{' '}
                -{' '}
                {copy.originHighlightTitle.replace(
                  /^verify_product_origin\s*-\s*/,
                  ''
                )}
              </h3>
              <p className="mb-[0px]! max-w-[65ch] text-[13px] leading-[1.5]! text-fg-secondary!">
                {copy.originHighlightBody}
              </p>
            </Card>
          )}

          <div className="flex flex-col gap-[10px]">
            {toolGroups.map((group) => (
              <details
                key={group.id}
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
                      {declutterCopy.toolGroupLabels[group.id]}
                    </span>
                  </span>
                  <Badge variant="default" className="shrink-0">
                    {group.tools.length} {declutterCopy.toolCountSuffix}
                  </Badge>
                </summary>
                <ul className="m-0 grid list-none grid-cols-1 gap-[10px] border-t-[1px] border-solid border-border-subtle p-[12px] md:grid-cols-2">
                  {group.tools.map((tool) => (
                    <li key={tool.name}>
                      <Card className="h-full p-[14px]">
                        <h3 className="m-0 mb-[4px]! text-[14px]! font-bold! text-fg-primary!">
                          <code className="font-mono break-all text-ink-primary">
                            {tool.name}
                          </code>
                        </h3>
                        <p className="mb-[0px]! max-w-[65ch] text-[13px] leading-[1.5]! text-fg-secondary!">
                          {tool.description}
                        </p>
                      </Card>
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* Discovery & Standards */}
      <section
        id="discovery"
        className="border-t-[1px] border-solid border-border-subtle bg-canvas py-[48px]! [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_220px]"
      >
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="mb-[18px]">
            <Badge variant="brand" className="mb-[8px]">
              {copy.discoveryBadge}
            </Badge>
            <h2 className="mb-[6px]! text-[24px]! leading-tight! font-bold! text-fg-primary!">
              {copy.discoveryTitle}
            </h2>
            <p className="mb-[0px]! max-w-[65ch] text-[15px] leading-[1.6]! text-fg-secondary!">
              {copy.discoverySubtitle}
            </p>
          </div>

          <details className="group rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-[8px] px-[16px] py-[10px] text-[14px] font-semibold text-fg-primary select-none [&::-webkit-details-marker]:hidden">
              <RouteUiIcon
                name="arrowRight"
                size={14}
                aria-hidden="true"
                className="shrink-0 text-fg-muted transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
              />
              <span>{declutterCopy.discoveryDetailsSummary}</span>
            </summary>
            <ul className="m-0 grid list-none grid-cols-1 gap-[12px] border-t-[1px] border-solid border-border-subtle p-[16px] md:grid-cols-2 lg:grid-cols-3">
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    /.well-known/mcp/server-card.json
                  </div>
                  <a
                    data-slot="link"
                    href="/.well-known/mcp/server-card.json"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryServerCardLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    server.json ({MCP_REGISTRY_NAME})
                  </div>
                  <a
                    data-slot="link"
                    href={REGISTRY_MANIFEST_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryRegistryManifestLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    claude.ai/directory/rate-vn
                  </div>
                  <a
                    data-slot="link"
                    href={CLAUDE_DIRECTORY_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryClaudeDirectoryLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    glama.ai/mcp/connectors/{MCP_REGISTRY_NAME}
                  </div>
                  <a
                    data-slot="link"
                    href={GLAMA_CONNECTOR_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryGlamaDirectoryLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    /.well-known/mcp.json
                  </div>
                  <a
                    data-slot="link"
                    href="/.well-known/mcp.json"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryLegacyMcpLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    /.well-known/ai-plugin.json
                  </div>
                  <a
                    data-slot="link"
                    href="/.well-known/ai-plugin.json"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryAiPluginLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    /.well-known/agent-card.json
                  </div>
                  <a
                    data-slot="link"
                    href="/.well-known/agent-card.json"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryAgentCardLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    {OPENAPI_URL}
                  </div>
                  <a
                    data-slot="link"
                    href={OPENAPI_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryOpenApiLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    /llms.txt
                  </div>
                  <a
                    data-slot="link"
                    href="/llms.txt"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryLlmsLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    /llms-full.txt
                  </div>
                  <a
                    data-slot="link"
                    href="/llms-full.txt"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryLlmsFullLabel}
                  </a>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    /developers
                  </div>
                  <IntentLink
                    href="/developers"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryDevelopersLabel}
                  </IntentLink>
                </Card>
              </li>
              <li>
                <Card className="h-full p-[16px]">
                  <div className="mb-[4px] font-mono text-[12px] text-ink-primary">
                    github.com/DOS/Rate
                  </div>
                  <a
                    data-slot="link"
                    href={GITHUB_ORG_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-[44px] items-center text-[14px] font-semibold text-fg-primary underline hover:text-brand-hover sm:min-h-9"
                  >
                    {copy.discoveryGithubLabel}
                  </a>
                </Card>
              </li>
            </ul>
          </details>
        </div>
      </section>
    </PageShell>
  );
}

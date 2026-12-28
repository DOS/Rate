import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { formatDecimal, formatNumber } from '@/lib/locale-format';
import { MCP_CANONICAL_ENDPOINT_URL } from '@/lib/mcp-registry-constants';
import { formatExpertStarsText, formatStarsText } from '@/lib/rating-display';
import { type SupportedRateLocale } from '@/lib/rate-i18n';

export type McpPlaygroundLocale = SupportedRateLocale;

export type McpToolPresetId =
  | 'search_verified_catalog'
  | 'audit_listing_url'
  | 'get_genuine_deals'
  | 'optimize_combo_cart'
  | 'get_price_history_summary'
  | 'verify_product_origin'
  | 'match_shopping_intent'
  | 'advise_buy_or_wait';

export type McpAgentRecipeId =
  | 'genuine-deal-to-buy-or-wait'
  | 'intent-match-to-origin-verify'
  | 'audit-url-to-combo-cart';

export interface McpAgentRecipeStep {
  readonly id: string;
  readonly toolId: McpToolPresetId;
  readonly label: Readonly<Record<McpPlaygroundLocale, string>>;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface McpAgentRecipe {
  readonly id: McpAgentRecipeId;
  readonly title: Readonly<Record<McpPlaygroundLocale, string>>;
  readonly description: Readonly<Record<McpPlaygroundLocale, string>>;
  readonly steps: readonly McpAgentRecipeStep[];
}

export type AiDigestInspectorFormat = 'json' | 'markdown';

export type AiDigestInspectorErrorKind =
  | 'invalid_query'
  | 'timeout'
  | 'too_large'
  | 'network_error'
  | 'invalid_json'
  | 'aborted'
  | null;

export interface ParsedAiDigestResponse {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly httpOk: boolean;
  readonly format: AiDigestInspectorFormat;
  readonly locale: McpPlaygroundLocale;
  readonly limit: number;
  readonly requestUrl: string;
  readonly freshness: string | null;
  readonly latencyMs: number | null;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly errorKind: AiDigestInspectorErrorKind;
  readonly errorMessage: string | null;
  readonly output: string;
}

export type McpClientConfigId =
  | 'claude-desktop'
  | 'cursor-claude-code'
  | 'chatgpt-codex'
  | 'gemini-cli'
  | 'antigravity';

export type McpOutputTab = 'json' | 'markdown';

export interface McpToolPreset {
  readonly id: McpToolPresetId;
  readonly name: McpToolPresetId;
  readonly label: Readonly<Record<McpPlaygroundLocale, string>>;
  readonly description: Readonly<Record<McpPlaygroundLocale, string>>;
  readonly defaultArgs: Readonly<Record<string, unknown>>;
  readonly previewOnly?: boolean;
}

export interface McpClientConfigSpec {
  readonly id: McpClientConfigId;
  readonly label: string;
  readonly filename: string;
  readonly description: Readonly<Record<McpPlaygroundLocale, string>>;
  readonly snippet: string;
}

export interface McpPlaygroundCopy {
  readonly badge: string;
  readonly title: string;
  readonly subtitle: string;
  readonly presetsLabel: string;
  readonly previewTag: string;
  readonly recipesLabel: string;
  readonly recipesHint: string;
  readonly recipeStepPrefix: string;
  readonly recipeLoadedAnnouncement: string;
  readonly argsLabel: string;
  readonly argsHint: string;
  readonly resetArgsButton: string;
  readonly runButton: string;
  readonly runningButton: string;
  readonly cancelButton: string;
  readonly copyCurlButton: string;
  readonly copyCurlAriaLabel: string;
  readonly responseHeading: string;
  readonly outputTabsAriaLabel: string;
  readonly tabJson: string;
  readonly tabMarkdown: string;
  readonly copyOutputButton: string;
  readonly copyOutputAriaLabel: string;
  readonly emptyStateTitle: string;
  readonly emptyStateBody: string;
  readonly statusOk: string;
  readonly statusError: string;
  readonly statusTimeout: string;
  readonly statusTooLarge: string;
  readonly statusNetworkError: string;
  readonly statusInvalidJson: string;
  readonly statusToolNotFound: string;
  readonly latencyUnitMs: string;
  readonly invalidArgsJson: string;
  readonly invalidArgsObject: string;
  readonly argsTooLarge: string;
  readonly truncatedNotice: string;
  readonly toolNotFoundTitle: string;
  readonly toolNotFoundBody: string;
  readonly copiedLabel: string;
  readonly copyFailedLabel: string;
  readonly copiedCurlAnnouncement: string;
  readonly copiedOutputAnnouncement: string;
  readonly copiedConfigAnnouncement: string;
  readonly clientsBadge: string;
  readonly clientsTitle: string;
  readonly clientsSubtitle: string;
  readonly clientsTabsAriaLabel: string;
  readonly copyConfigButton: string;
  readonly copyConfigAriaPrefix: string;
  readonly configPathLabel: string;
  readonly endpointLabel: string;
  readonly noAuthNote: string;
  readonly digestBadge: string;
  readonly digestTitle: string;
  readonly digestSubtitle: string;
  readonly digestFormatAriaLabel: string;
  readonly digestLocaleLabel: string;
  readonly digestLocaleAriaLabel: string;
  readonly digestLimitLabel: string;
  readonly digestLimitAriaLabel: string;
  readonly digestRunButton: string;
  readonly digestRunningButton: string;
  readonly digestCancelButton: string;
  readonly digestCopyCurlButton: string;
  readonly digestCopyCurlAriaLabel: string;
  readonly digestCopyOutputButton: string;
  readonly digestCopyOutputAriaLabel: string;
  readonly digestEmptyTitle: string;
  readonly digestEmptyBody: string;
  readonly digestFreshnessLabel: string;
  readonly digestInvalidQuery: string;
  readonly digestCopiedCurlAnnouncement: string;
  readonly digestCopiedOutputAnnouncement: string;
  readonly digestTruncatedNotice: string;
}

export type McpResponseErrorKind =
  'timeout' | 'too_large' | 'network_error' | 'invalid_json' | 'aborted' | null;

export interface ParsedMcpResponse {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly httpOk: boolean;
  readonly isToolError: boolean;
  readonly isToolNotFound: boolean;
  readonly latencyMs: number | null;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly errorKind: McpResponseErrorKind;
  readonly errorMessage: string | null;
  readonly rawJson: string;
  readonly markdown: string;
}

export interface McpJsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly method: 'tools/call';
  readonly params: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  };
}

export const MCP_PLAYGROUND_ENDPOINT = '/api/mcp';
export const MCP_PLAYGROUND_CANONICAL_URL = MCP_CANONICAL_ENDPOINT_URL;
export const AI_DIGEST_INSPECTOR_PATH = '/api/v1/rate/ai-digest';
export const AI_DIGEST_INSPECTOR_CANONICAL_ORIGIN = 'https://rate.vn';
export const AI_DIGEST_INSPECTOR_DEFAULT_LIMIT = 5;
export const AI_DIGEST_INSPECTOR_MIN_LIMIT = 1;
export const AI_DIGEST_INSPECTOR_MAX_LIMIT = 20;
export const AI_DIGEST_INSPECTOR_FORMATS: readonly AiDigestInspectorFormat[] = [
  'json',
  'markdown',
];
export const MCP_PLAYGROUND_TIMEOUT_MS = 15_000;
export const MCP_PLAYGROUND_MAX_RESPONSE_BYTES = 1_048_576;
export const MCP_PLAYGROUND_MAX_ARGS_CHARS = 8_192;
export const MCP_PLAYGROUND_MAX_PRETTY_CHARS = 256_000;
export const MCP_PLAYGROUND_MAX_JSON_DEPTH = 24;
export const MCP_PLAYGROUND_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const SAFE_TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;
const SAFE_CATEGORY_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PRINTABLE_ASCII_HEADER_RE = /^[\x20-\x7E]+$/;
const TOOL_NOT_FOUND_TEXT_RE =
  /unknown tool|tool not found|not registered|unsupported tool|does not exist|method not found/i;
const DEFAULT_FALLBACK_ENDPOINT = 'https://mcp.rate.vn';

export const MCP_PLAYGROUND_COPY: Readonly<
  Record<McpPlaygroundLocale, McpPlaygroundCopy>
> = {
  vi: {
    badge: 'Thử nghiệm trực tiếp',
    title: 'MCP & AI Agent Playground',
    subtitle:
      'Gọi thử các công cụ MCP chỉ đọc trực tiếp trên trình duyệt qua Streamable HTTP (/api/mcp), xem kết quả JSON hoặc Markdown và sao chép lệnh cURL trong 1 chạm.',
    presetsLabel: 'Chọn công cụ mẫu (chỉ đọc)',
    previewTag: 'Sắp mở',
    recipesLabel: 'Kịch bản agent nhiều bước (nạp tham số 1 chạm)',
    recipesHint:
      'Chọn từng bước để tự động nạp công cụ và tham số JSON mẫu vào khung chạy bên dưới.',
    recipeStepPrefix: 'Bước',
    recipeLoadedAnnouncement: 'Đã nạp bước kịch bản vào playground.',
    argsLabel: 'Tham số JSON (params.arguments)',
    argsHint: 'Mọi công cụ đều chỉ đọc, không cần API key và giới hạn 15 giây.',
    resetArgsButton: 'Đặt lại mẫu',
    runButton: 'Chạy công cụ',
    runningButton: 'Đang gọi...',
    cancelButton: 'Hủy',
    copyCurlButton: 'Sao chép cURL',
    copyCurlAriaLabel: 'Sao chép lệnh cURL JSON-RPC 2.0',
    responseHeading: 'Kết quả phản hồi',
    outputTabsAriaLabel: 'Chế độ xem kết quả MCP',
    tabJson: 'JSON',
    tabMarkdown: 'Markdown',
    copyOutputButton: 'Sao chép',
    copyOutputAriaLabel: 'Sao chép nội dung kết quả MCP',
    emptyStateTitle: 'Chưa có phản hồi nào',
    emptyStateBody:
      'Chọn một công cụ mẫu bên trên rồi bấm "Chạy công cụ" để gửi yêu cầu JSON-RPC 2.0 thật tới Rate MCP Server.',
    statusOk: 'Thành công',
    statusError: 'Lỗi',
    statusTimeout: 'Hết giờ (15s)',
    statusTooLarge: 'Quá 1 MB',
    statusNetworkError: 'Lỗi mạng',
    statusInvalidJson: 'JSON không hợp lệ',
    statusToolNotFound: 'Chưa kích hoạt',
    latencyUnitMs: 'ms',
    invalidArgsJson: 'Tham số JSON không hợp lệ. Vui lòng kiểm tra cú pháp.',
    invalidArgsObject:
      'Tham số phải là một đối tượng JSON (ví dụ {"query": "iPhone 16"}).',
    argsTooLarge: 'Tham số vượt quá giới hạn 8.192 ký tự.',
    truncatedNotice:
      'Phản hồi vượt quá giới hạn an toàn 1 MB nên đã được cắt gọn để bảo vệ trình duyệt.',
    toolNotFoundTitle: 'Công cụ này chưa được đăng ký trên máy chủ hiện tại',
    toolNotFoundBody:
      'Máy chủ hiện tại chưa đăng ký công cụ này. Bạn có thể chọn một trong 8 công cụ mẫu đang hoạt động ngay bên trên.',
    copiedLabel: 'Đã sao chép',
    copyFailedLabel: 'Không thể sao chép',
    copiedCurlAnnouncement: 'Đã sao chép lệnh cURL.',
    copiedOutputAnnouncement: 'Đã sao chép kết quả MCP.',
    copiedConfigAnnouncement: 'Đã sao chép cấu hình MCP client.',
    clientsBadge: 'Cấu hình 1 chạm',
    clientsTitle: 'Cài đặt nhanh cho 5 ứng dụng AI phổ biến',
    clientsSubtitle:
      'Chọn trợ lý AI của bạn để lấy cấu hình HTTP chuẩn kết nối thẳng tới https://mcp.rate.vn (phát triển bởi DOS, không cần xác thực).',
    clientsTabsAriaLabel: 'Chọn ứng dụng MCP client',
    copyConfigButton: 'Sao chép cấu hình',
    copyConfigAriaPrefix: 'Sao chép cấu hình MCP cho',
    configPathLabel: 'Tệp cấu hình',
    endpointLabel: 'Endpoint',
    noAuthNote: 'Miễn phí, chỉ đọc, không cần API key',
    digestBadge: 'API RAG cho nhà phát triển',
    digestTitle: 'Kiểm tra /api/v1/rate/ai-digest',
    digestSubtitle:
      'Công cụ thăm dò API dành cho kỹ sư tích hợp RAG và AI agent trên trang /mcp: xem trước dữ liệu deal thật, cảnh báo giảm giá ảo và chênh lệch giá theo định dạng JSON hoặc Markdown (thang 5 sao).',
    digestFormatAriaLabel: 'Chọn định dạng phản hồi ai-digest',
    digestLocaleLabel: 'Ngôn ngữ dữ liệu',
    digestLocaleAriaLabel: 'Chọn ngôn ngữ cho ai-digest',
    digestLimitLabel: 'Giới hạn mục',
    digestLimitAriaLabel: 'Chọn số lượng mục tối đa từ 1 đến 20',
    digestRunButton: 'Tải digest',
    digestRunningButton: 'Đang tải...',
    digestCancelButton: 'Hủy',
    digestCopyCurlButton: 'Sao chép cURL',
    digestCopyCurlAriaLabel: 'Sao chép lệnh cURL cho ai-digest',
    digestCopyOutputButton: 'Sao chép',
    digestCopyOutputAriaLabel: 'Sao chép phản hồi ai-digest',
    digestEmptyTitle: 'Chưa có dữ liệu digest',
    digestEmptyBody:
      'Chọn định dạng JSON hoặc Markdown, ngôn ngữ và giới hạn mục rồi bấm "Tải digest" để gọi trực tiếp /api/v1/rate/ai-digest.',
    digestFreshnessLabel: 'Độ tươi dữ liệu',
    digestInvalidQuery:
      'Tham số ai-digest không hợp lệ. Chỉ chấp nhận format json/markdown, locale vi/en và limit từ 1 đến 20.',
    digestCopiedCurlAnnouncement: 'Đã sao chép lệnh cURL ai-digest.',
    digestCopiedOutputAnnouncement: 'Đã sao chép nội dung ai-digest.',
    digestTruncatedNotice:
      'Phản hồi ai-digest vượt quá giới hạn an toàn 1 MB nên đã được cắt gọn.',
  },
  en: {
    badge: 'Interactive Sandbox',
    title: 'MCP & AI Agent Playground',
    subtitle:
      'Execute live read-only MCP tool calls directly from your browser via Streamable HTTP (/api/mcp), inspect formatted JSON or extracted Markdown, and copy cURL snippets in one click.',
    presetsLabel: 'Select a read-only tool preset',
    previewTag: 'Coming soon',
    recipesLabel: 'Multi-step agent recipes (1-click arg loader)',
    recipesHint:
      'Click any step to load its tool preset and localized JSON arguments into the runner below.',
    recipeStepPrefix: 'Step',
    recipeLoadedAnnouncement: 'Loaded recipe step into the playground.',
    argsLabel: 'JSON Arguments (params.arguments)',
    argsHint:
      'Every tool is stateless, read-only, zero-auth, and capped at 15s.',
    resetArgsButton: 'Reset preset',
    runButton: 'Run tool',
    runningButton: 'Running...',
    cancelButton: 'Cancel',
    copyCurlButton: 'Copy cURL',
    copyCurlAriaLabel: 'Copy JSON-RPC 2.0 cURL command',
    responseHeading: 'Response output',
    outputTabsAriaLabel: 'MCP response format tabs',
    tabJson: 'JSON',
    tabMarkdown: 'Markdown',
    copyOutputButton: 'Copy',
    copyOutputAriaLabel: 'Copy MCP response output',
    emptyStateTitle: 'No response yet',
    emptyStateBody:
      'Pick a preset tool above and click "Run tool" to send a live JSON-RPC 2.0 request to the Rate MCP Server.',
    statusOk: 'OK',
    statusError: 'Error',
    statusTimeout: 'Timed out (15s)',
    statusTooLarge: 'Over 1 MB',
    statusNetworkError: 'Network error',
    statusInvalidJson: 'Invalid JSON',
    statusToolNotFound: 'Not enabled',
    latencyUnitMs: 'ms',
    invalidArgsJson: 'Invalid JSON arguments. Please check syntax.',
    invalidArgsObject:
      'Arguments must be a JSON object (for example {"query": "iPhone 16"}).',
    argsTooLarge: 'Arguments exceed the 8,192-character limit.',
    truncatedNotice:
      'The response exceeded the 1 MB browser safety cap and was truncated.',
    toolNotFoundTitle: 'This tool is not registered on the current server yet',
    toolNotFoundBody:
      'The current server has not registered this tool yet. Try one of the 8 live tool presets above.',
    copiedLabel: 'Copied',
    copyFailedLabel: 'Copy failed',
    copiedCurlAnnouncement: 'Copied cURL command.',
    copiedOutputAnnouncement: 'Copied MCP response.',
    copiedConfigAnnouncement: 'Copied MCP client config.',
    clientsBadge: '1-Click Client Configs',
    clientsTitle: 'Connect 5 AI clients in seconds',
    clientsSubtitle:
      'Pick your AI assistant to copy the verified HTTP config for https://mcp.rate.vn (built by DOS, zero authentication required).',
    clientsTabsAriaLabel: 'Select an MCP client',
    copyConfigButton: 'Copy config',
    copyConfigAriaPrefix: 'Copy MCP config for',
    configPathLabel: 'Config file',
    endpointLabel: 'Endpoint',
    noAuthNote: 'Public, read-only, no API key required',
    digestBadge: 'Developer RAG API Probe',
    digestTitle: 'Inspect /api/v1/rate/ai-digest',
    digestSubtitle:
      'Developer-only endpoint probe on /mcp for RAG and AI agent builders: preview verified genuine deals, fake-sale traps, and price spreads as JSON or Markdown (5-star scale).',
    digestFormatAriaLabel: 'Select ai-digest response format',
    digestLocaleLabel: 'Digest locale',
    digestLocaleAriaLabel: 'Select locale for ai-digest',
    digestLimitLabel: 'Item limit',
    digestLimitAriaLabel: 'Select maximum items between 1 and 20',
    digestRunButton: 'Fetch digest',
    digestRunningButton: 'Fetching...',
    digestCancelButton: 'Cancel',
    digestCopyCurlButton: 'Copy cURL',
    digestCopyCurlAriaLabel: 'Copy ai-digest cURL command',
    digestCopyOutputButton: 'Copy',
    digestCopyOutputAriaLabel: 'Copy ai-digest response',
    digestEmptyTitle: 'No digest loaded yet',
    digestEmptyBody:
      'Pick JSON or Markdown, locale, and item limit, then click "Fetch digest" to probe /api/v1/rate/ai-digest live.',
    digestFreshnessLabel: 'Data freshness',
    digestInvalidQuery:
      'Invalid ai-digest query parameters. Expected format json/markdown, locale vi/en, and limit between 1 and 20.',
    digestCopiedCurlAnnouncement: 'Copied ai-digest cURL command.',
    digestCopiedOutputAnnouncement: 'Copied ai-digest response.',
    digestTruncatedNotice:
      'The ai-digest response exceeded the 1 MB browser safety cap and was truncated.',
  },
};

export const MCP_TOOL_PRESETS: readonly McpToolPreset[] = [
  {
    id: 'search_verified_catalog',
    name: 'search_verified_catalog',
    label: {
      vi: 'Tìm danh mục xác thực',
      en: 'Search catalog',
    },
    description: {
      vi: 'Tìm sản phẩm, dịch vụ và địa điểm với giá sàn đã kiểm duyệt.',
      en: 'Search verified products, services, and places with floor prices.',
    },
    defaultArgs: {
      query: 'iPhone 16 Pro',
      category: 'smartphones',
      locale: 'vi',
    },
  },
  {
    id: 'audit_listing_url',
    name: 'audit_listing_url',
    label: {
      vi: 'Kiểm tra URL niêm yết',
      en: 'Audit listing URL',
    },
    description: {
      vi: 'Đối chiếu URL từ 22 sàn TMĐT để phát hiện giảm giá ảo và rủi ro shop.',
      en: 'Audit a store URL across 22 retailers for fake discounts and seller risk.',
    },
    defaultArgs: {
      url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
      locale: 'vi',
    },
  },
  {
    id: 'get_genuine_deals',
    name: 'get_genuine_deals',
    label: {
      vi: 'Deal thật dưới trung vị',
      en: 'Genuine deals',
    },
    description: {
      vi: 'Lọc các mức giá thật thấp hơn trung vị thị trường từ cửa hàng uy tín.',
      en: 'Fetch verified below-median floor deals from trusted stores.',
    },
    defaultArgs: {
      category: 'smartphones',
      officialOnly: false,
      limit: 5,
      locale: 'vi',
    },
  },
  {
    id: 'optimize_combo_cart',
    name: 'optimize_combo_cart',
    label: {
      vi: 'Tối ưu giỏ hàng đa shop',
      en: 'Optimize combo cart',
    },
    description: {
      vi: 'So sánh mua 1 cửa hàng và tách tối đa 3 cửa hàng để tối ưu tổng tiền.',
      en: 'Compare single-store vs multi-store checkout plans with trust filters.',
    },
    defaultArgs: {
      items: ['apple-iphone-16-128gb', 'apple-airpods-pro-2-usb-c'],
      maxStores: 3,
      minTrust: 80,
      shippingVndPerOrder: 0,
      locale: 'vi',
    },
  },
  {
    id: 'get_price_history_summary',
    name: 'get_price_history_summary',
    label: {
      vi: 'Lịch sử giá 30/90 ngày',
      en: 'Price history summary',
    },
    description: {
      vi: 'Xem biên độ giá 30 hoặc 90 ngày, đáy lịch sử và tín hiệu thời điểm mua.',
      en: 'Inspect 30d/90d price bands, all-time lows, and buy-timing signal.',
    },
    defaultArgs: {
      slug: 'apple-iphone-16-pro-max-256gb',
      days: 30,
      locale: 'vi',
    },
  },
  {
    id: 'verify_product_origin',
    name: 'verify_product_origin',
    label: {
      vi: 'Xác minh mã vạch & xuất xứ',
      en: 'Verify product origin',
    },
    description: {
      vi: 'Kiểm tra tiền tố GS1, xuất xứ công bố và bằng chứng DOS Chain (Zero-PII).',
      en: 'Check GS1 prefix, declared origin, and DOS Chain proof (Zero-PII).',
    },
    defaultArgs: {
      code: '8934563138165',
      locale: 'vi',
    },
  },
  {
    id: 'match_shopping_intent',
    name: 'match_shopping_intent',
    label: {
      vi: 'Khớp nhu cầu mua sắm',
      en: 'Match shopping intent',
    },
    description: {
      vi: 'Phân tích câu hỏi mua sắm tự nhiên để đề xuất sản phẩm phù hợp còn hàng với đánh giá 5 sao.',
      en: 'Match natural-language buying goals to verified in-stock picks with 5-star ratings.',
    },
    defaultArgs: {
      query: 'laptop mong nhe duoi 25 trieu cho sinh vien',
      locale: 'vi',
    },
  },
  {
    id: 'advise_buy_or_wait',
    name: 'advise_buy_or_wait',
    label: {
      vi: 'Tư vấn mua hay chờ',
      en: 'Buy or wait advisor',
    },
    description: {
      vi: 'Đánh giá nên mua ngay hay chờ giảm giá dựa trên đáy giá EU Omnibus 30 ngày, chu kỳ 90 ngày, độ tin cậy đánh giá và tồn kho xác thực.',
      en: 'Advise whether to buy now or wait using 30-day EU Omnibus floors, 90-day price cycles, review trust, and verified stock depth.',
    },
    defaultArgs: {
      slug: 'apple-iphone-16-pro-max-256gb',
      locale: 'vi',
    },
  },
];

export const MCP_AGENT_RECIPES: readonly McpAgentRecipe[] = [
  {
    id: 'genuine-deal-to-buy-or-wait',
    title: {
      vi: 'Tìm deal thật -> Tư vấn mua hay chờ',
      en: 'Find genuine deal -> Check buy-or-wait',
    },
    description: {
      vi: 'Lọc các deal dưới trung vị thị trường trước, sau đó kiểm tra tín hiệu EU Omnibus 30 ngày cho một mã sản phẩm cụ thể.',
      en: 'Discover verified below-median deals first, then check 30-day EU Omnibus buy-or-wait timing for a product slug.',
    },
    steps: [
      {
        id: 'find-deals',
        toolId: 'get_genuine_deals',
        label: {
          vi: 'Tìm deal thật',
          en: 'Find genuine deals',
        },
        args: {
          category: 'smartphones',
          officialOnly: false,
          limit: 5,
          locale: 'vi',
        },
      },
      {
        id: 'check-buy-or-wait',
        toolId: 'advise_buy_or_wait',
        label: {
          vi: 'Kiểm tra mua hay chờ',
          en: 'Advise buy or wait',
        },
        args: {
          slug: 'apple-iphone-16-pro-max-256gb',
          locale: 'vi',
        },
      },
    ],
  },
  {
    id: 'intent-match-to-origin-verify',
    title: {
      vi: 'Khớp nhu cầu -> Xác minh xuất xứ',
      en: 'Intent match -> Origin verify',
    },
    description: {
      vi: 'Tìm gợi ý từ ngôn ngữ tự nhiên, sau đó đối chiếu mã vạch GS1 và bằng chứng DOS Chain (Zero-PII).',
      en: 'Turn a natural-language buying goal into verified picks, then verify GS1 barcode origin and DOS Chain proof (Zero-PII).',
    },
    steps: [
      {
        id: 'intent-match',
        toolId: 'match_shopping_intent',
        label: {
          vi: 'Khớp nhu cầu',
          en: 'Match intent',
        },
        args: {
          query: 'laptop mong nhe duoi 25 trieu cho sinh vien',
          locale: 'vi',
        },
      },
      {
        id: 'origin-verify',
        toolId: 'verify_product_origin',
        label: {
          vi: 'Xác minh xuất xứ',
          en: 'Verify origin',
        },
        args: {
          code: '8934563138165',
          locale: 'vi',
        },
      },
    ],
  },
  {
    id: 'audit-url-to-combo-cart',
    title: {
      vi: 'Kiểm tra URL -> Tối ưu giỏ hàng',
      en: 'Audit URL -> Optimize combo cart',
    },
    description: {
      vi: 'Đối chiếu giảm giá ảo của một link bán hàng trước khi tính phương án chia đơn tối ưu tổng tiền.',
      en: 'Audit a store link for inflated discounts before optimizing a multi-store checkout plan.',
    },
    steps: [
      {
        id: 'audit-url',
        toolId: 'audit_listing_url',
        label: {
          vi: 'Kiểm tra URL',
          en: 'Audit listing URL',
        },
        args: {
          url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
          locale: 'vi',
        },
      },
      {
        id: 'optimize-cart',
        toolId: 'optimize_combo_cart',
        label: {
          vi: 'Tối ưu giỏ hàng',
          en: 'Optimize cart',
        },
        args: {
          items: ['apple-iphone-16-128gb', 'apple-airpods-pro-2-usb-c'],
          maxStores: 3,
          minTrust: 80,
          shippingVndPerOrder: 0,
          locale: 'vi',
        },
      },
    ],
  },
];

export function getMcpAgentRecipeById(id: string): McpAgentRecipe | null {
  return MCP_AGENT_RECIPES.find((recipe) => recipe.id === id) ?? null;
}

export function resolveRecipeStepSelection(
  recipeId: string,
  stepIndex: number,
  locale: McpPlaygroundLocale
): {
  readonly recipe: McpAgentRecipe;
  readonly step: McpAgentRecipeStep;
  readonly toolId: McpToolPresetId;
  readonly args: Record<string, unknown>;
  readonly argsText: string;
} | null {
  const recipe = getMcpAgentRecipeById(recipeId);
  if (!recipe) return null;
  if (
    typeof stepIndex !== 'number' ||
    !Number.isInteger(stepIndex) ||
    stepIndex < 0 ||
    stepIndex >= recipe.steps.length
  ) {
    return null;
  }
  const step = recipe.steps[stepIndex]!;
  const safeArgs = stripUnsafeJsonKeys(step.args) as Record<string, unknown>;
  if (Object.hasOwn(safeArgs, 'locale')) {
    setOwnProperty(safeArgs, 'locale', locale);
  }
  return {
    recipe,
    step,
    toolId: step.toolId,
    args: safeArgs,
    argsText: JSON.stringify(safeArgs, null, 2),
  };
}

export function sanitizeMcpEndpointUrl(rawEndpoint: unknown): string {
  if (typeof rawEndpoint !== 'string') return DEFAULT_FALLBACK_ENDPOINT;
  const trimmed = rawEndpoint.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    HAS_CONTROL_CHAR_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed)
  ) {
    return DEFAULT_FALLBACK_ENDPOINT;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return DEFAULT_FALLBACK_ENDPOINT;
    }
    if (parsed.username || parsed.password) {
      return DEFAULT_FALLBACK_ENDPOINT;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return DEFAULT_FALLBACK_ENDPOINT;
  }
}

export function buildMcpClientConfig(
  clientId: McpClientConfigId,
  rawEndpoint: string = MCP_PLAYGROUND_CANONICAL_URL
): McpClientConfigSpec {
  const endpoint = sanitizeMcpEndpointUrl(rawEndpoint);

  switch (clientId) {
    case 'claude-desktop':
      return {
        id: 'claude-desktop',
        label: 'Claude Desktop',
        filename: 'claude_desktop_config.json',
        description: {
          vi: 'Thêm vào tệp cấu hình Claude Desktop qua cầu nối mcp-remote (không cần API key).',
          en: 'Add to your Claude Desktop config using mcp-remote (no API key required).',
        },
        snippet: JSON.stringify(
          {
            mcpServers: {
              'rate-vn': {
                command: 'npx',
                args: ['-y', 'mcp-remote', endpoint],
              },
            },
          },
          null,
          2
        ),
      };
    case 'cursor-claude-code':
      return {
        id: 'cursor-claude-code',
        label: 'Cursor / Claude Code',
        filename: '.cursor/mcp.json | .mcp.json',
        description: {
          vi: 'Dùng chung cho Cursor và Claude Code với giao thức Streamable HTTP.',
          en: 'Works in both Cursor and Claude Code via native Streamable HTTP.',
        },
        snippet: JSON.stringify(
          {
            mcpServers: {
              'rate-vn': {
                type: 'streamable-http',
                url: endpoint,
              },
            },
          },
          null,
          2
        ),
      };
    case 'chatgpt-codex':
      return {
        id: 'chatgpt-codex',
        label: 'ChatGPT / Codex',
        filename: 'Codex CLI & ChatGPT Connectors',
        description: {
          vi: 'Chạy 1 lệnh trong OpenAI Codex CLI hoặc dán URL trực tiếp vào ChatGPT Connectors.',
          en: 'Run one command in OpenAI Codex CLI or paste the URL into ChatGPT Connectors.',
        },
        snippet: [
          '# OpenAI Codex CLI',
          `codex mcp add rate-vn --url ${endpoint}`,
          '',
          '# ChatGPT MCP Connector',
          '# Name: Rate MCP Server',
          `# Server URL: ${endpoint}`,
          '# Authentication: None (public read-only)',
        ].join('\n'),
      };
    case 'gemini-cli':
      return {
        id: 'gemini-cli',
        label: 'Gemini CLI',
        filename: '~/.gemini/settings.json',
        description: {
          vi: 'Cấu hình HTTP trực tiếp cho Gemini CLI qua khóa httpUrl.',
          en: 'Direct HTTP configuration for Gemini CLI via httpUrl.',
        },
        snippet: JSON.stringify(
          {
            mcpServers: {
              'rate-vn': {
                httpUrl: endpoint,
              },
            },
          },
          null,
          2
        ),
      };
    case 'antigravity':
      return {
        id: 'antigravity',
        label: 'Antigravity',
        filename: '~/.gemini/config/mcp_config.json',
        description: {
          vi: 'Cấu hình Streamable HTTP cho Antigravity (toàn cục hoặc .agents/mcp_config.json trong workspace).',
          en: 'Streamable HTTP config for Antigravity (global or workspace .agents/mcp_config.json).',
        },
        snippet: JSON.stringify(
          {
            mcpServers: {
              'rate-vn': {
                serverUrl: endpoint,
              },
            },
          },
          null,
          2
        ),
      };
  }
}

export const MCP_CLIENT_CONFIG_IDS: readonly McpClientConfigId[] = [
  'claude-desktop',
  'cursor-claude-code',
  'chatgpt-codex',
  'gemini-cli',
  'antigravity',
];

export function buildAllMcpClientConfigs(
  endpoint: string = MCP_PLAYGROUND_CANONICAL_URL
): readonly McpClientConfigSpec[] {
  return MCP_CLIENT_CONFIG_IDS.map((id) => buildMcpClientConfig(id, endpoint));
}

export const MCP_CLIENT_CONFIGS: readonly McpClientConfigSpec[] =
  buildAllMcpClientConfigs(MCP_PLAYGROUND_CANONICAL_URL);

export function getMcpToolPresetById(id: string): McpToolPreset | null {
  return MCP_TOOL_PRESETS.find((preset) => preset.id === id) ?? null;
}

export function getLocalizedDefaultArgs(
  preset: McpToolPreset,
  locale: McpPlaygroundLocale
): Record<string, unknown> {
  const safeCopy = stripUnsafeJsonKeys(preset.defaultArgs) as Record<
    string,
    unknown
  >;
  if (Object.hasOwn(safeCopy, 'locale')) {
    setOwnProperty(safeCopy, 'locale', locale);
  }
  return safeCopy;
}

export function formatPresetArgsJson(
  preset: McpToolPreset,
  locale: McpPlaygroundLocale
): string {
  return JSON.stringify(getLocalizedDefaultArgs(preset, locale), null, 2);
}

/**
 * Recursively strips `__proto__`, `constructor`, and `prototype` keys and
 * bounds object depth so untrusted JSON payloads can never pollute prototypes
 * or blow the call stack.
 */
export function stripUnsafeJsonKeys(
  value: unknown,
  maxDepth: number = MCP_PLAYGROUND_MAX_JSON_DEPTH,
  depth = 0
): unknown {
  if (depth >= maxDepth) {
    return null;
  }
  if (value === null || value === undefined) {
    return value === undefined ? null : null;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return null;
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      out.push(stripUnsafeJsonKeys(value[i], maxDepth, depth + 1));
    }
    return out;
  }
  if (typeof value === 'object') {
    const clean: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    const keys = Object.keys(value as Record<string, unknown>);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (MCP_PLAYGROUND_FORBIDDEN_KEYS.has(key)) {
        continue;
      }
      if (!Object.hasOwn(value, key)) {
        continue;
      }
      const nextVal = stripUnsafeJsonKeys(
        (value as Record<string, unknown>)[key],
        maxDepth,
        depth + 1
      );
      setOwnProperty(clean, key, nextVal);
    }
    return clean;
  }
  return null;
}

export function parseSafeJson(
  rawText: string,
  maxDepth: number = MCP_PLAYGROUND_MAX_JSON_DEPTH
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (typeof rawText !== 'string') {
    return { ok: false };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed, (key, value: unknown) => {
      if (key && MCP_PLAYGROUND_FORBIDDEN_KEYS.has(key)) {
        return undefined;
      }
      return value;
    });
    return { ok: true, value: stripUnsafeJsonKeys(parsed, maxDepth) };
  } catch {
    return { ok: false };
  }
}

export function utf8ByteLength(text: string): number {
  if (typeof text !== 'string' || text.length === 0) return 0;
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(text).byteLength;
  }
  return Buffer.byteLength(text, 'utf8');
}

export function sliceUtf8ToMaxBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (typeof TextEncoder === 'function' && typeof TextDecoder === 'function') {
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength <= maxBytes) return text;
    let end = maxBytes;
    // Drop any incomplete trailing multi-byte UTF-8 sequence (e.g. 2/3/4-byte rune).
    while (end > 0) {
      const last = encoded[end - 1]!;
      if (last < 0x80) break;
      let lead = end - 1;
      while (lead > 0 && (encoded[lead]! & 0xc0) === 0x80) {
        lead -= 1;
      }
      const leadByte = encoded[lead]!;
      const seqLen =
        leadByte >= 0xf0 ? 4 : leadByte >= 0xe0 ? 3 : leadByte >= 0xc0 ? 2 : 1;
      if (lead + seqLen <= end) break;
      end = lead;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(
      encoded.subarray(0, end)
    );
  }
  return text.slice(0, maxBytes);
}

export function parseMcpArgumentsInput(
  rawText: string,
  locale: McpPlaygroundLocale
):
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | { readonly ok: false; readonly message: string } {
  const copy = MCP_PLAYGROUND_COPY[locale];
  if (
    typeof rawText !== 'string' ||
    rawText.length > MCP_PLAYGROUND_MAX_ARGS_CHARS
  ) {
    return { ok: false, message: copy.argsTooLarge };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: true, args: {} };
  }
  const parsed = parseSafeJson(trimmed);
  if (!parsed.ok) {
    return { ok: false, message: copy.invalidArgsJson };
  }
  if (!isPlainRecord(parsed.value)) {
    return { ok: false, message: copy.invalidArgsObject };
  }
  return { ok: true, args: parsed.value };
}

export function buildMcpJsonRpcRequest(
  toolName: string,
  rawArgs: unknown,
  requestId: number | string = 1
): McpJsonRpcRequest {
  const safeName =
    typeof toolName === 'string' && SAFE_TOOL_NAME_RE.test(toolName.trim())
      ? toolName.trim()
      : 'search_verified_catalog';
  const safeArgs = isPlainRecord(rawArgs)
    ? (stripUnsafeJsonKeys(rawArgs) as Record<string, unknown>)
    : (Object.create(null) as Record<string, unknown>);
  const safeId =
    typeof requestId === 'number' && Number.isFinite(requestId)
      ? Math.trunc(requestId)
      : typeof requestId === 'string' && requestId.trim().length > 0
        ? requestId.trim().slice(0, 64)
        : 1;

  return {
    jsonrpc: '2.0',
    id: safeId,
    method: 'tools/call',
    params: {
      name: safeName,
      arguments: safeArgs,
    },
  };
}

function escapeShellSingleQuoted(value: string): string {
  return value.split('\0').join('').replace(/'/g, "'\\''");
}

export function formatMcpCurlSnippet(
  toolName: string,
  rawArgs: unknown,
  endpointUrl: string = MCP_PLAYGROUND_CANONICAL_URL
): string {
  const safeEndpoint = sanitizeMcpEndpointUrl(endpointUrl);
  const payload = JSON.stringify(buildMcpJsonRpcRequest(toolName, rawArgs, 1));
  return [
    `curl -sS -X POST '${escapeShellSingleQuoted(safeEndpoint)}' \\`,
    "  -H 'Content-Type: application/json' \\",
    "  -H 'Accept: application/json, text/event-stream' \\",
    `  --data-raw '${escapeShellSingleQuoted(payload)}'`,
  ].join('\n');
}

function unwrapSseJsonPayload(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('event:') && !trimmed.startsWith('data:')) {
    return trimmed;
  }
  const lines = trimmed.split(/\r?\n/);
  const dataLines: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith('data:')) {
      const value = line.slice(5).trim();
      if (value && value !== '[DONE]') {
        dataLines.push(value);
      }
    }
  }
  if (dataLines.length === 0) return trimmed;
  return dataLines[dataLines.length - 1]!;
}

export function isToolNotFoundResponse(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  const record = parsed as Record<string, unknown>;

  const rpcError = record.error;
  if (rpcError && typeof rpcError === 'object') {
    const errRecord = rpcError as Record<string, unknown>;
    const code = errRecord.code;
    const message =
      typeof errRecord.message === 'string' ? errRecord.message : '';
    if (code === -32601) return true;
    if (code === -32602 && TOOL_NOT_FOUND_TEXT_RE.test(message)) return true;
    if (TOOL_NOT_FOUND_TEXT_RE.test(message)) return true;
  }

  const result = record.result;
  if (result && typeof result === 'object') {
    const resRecord = result as Record<string, unknown>;
    if (resRecord.isError === true) {
      const content = resRecord.content;
      if (Array.isArray(content)) {
        for (let i = 0; i < content.length; i += 1) {
          const item = content[i];
          if (item && typeof item === 'object') {
            const text = (item as Record<string, unknown>).text;
            if (typeof text === 'string' && TOOL_NOT_FOUND_TEXT_RE.test(text)) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

const EXPERT_TEN_POINT_KEY_RE =
  /^(?:expert_(?:rating|score)_10|jreviews_score_10|rating_10|score_10)$/i;
const FIVE_STAR_KEY_RE = /rating_5|stars_5|score_5/i;

function formatMarkdownKeyLabel(
  key: string,
  locale: McpPlaygroundLocale
): string {
  if (EXPERT_TEN_POINT_KEY_RE.test(key)) {
    return locale === 'vi' ? 'Chuyên gia' : 'Expert';
  }
  return key;
}

function formatScalarForMarkdown(
  key: string,
  value: unknown,
  locale: McpPlaygroundLocale
): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '-';
    if (EXPERT_TEN_POINT_KEY_RE.test(key)) {
      return formatExpertStarsText(value, locale) ?? '-';
    }
    if (FIVE_STAR_KEY_RE.test(key)) {
      return value > 0 ? formatStarsText(value, locale, 1) : '-';
    }
    return String(value);
  }
  if (typeof value === 'string') {
    return value.replace(/[\r\n]+/g, ' ').trim() || '-';
  }
  return JSON.stringify(value);
}

function firstFiniteNumber(
  rec: Record<string, unknown>,
  keys: readonly string[]
): number | null {
  for (let i = 0; i < keys.length; i += 1) {
    const val = rec[keys[i]!];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return null;
}

function firstNonEmptyString(
  rec: Record<string, unknown>,
  keys: readonly string[]
): string | null {
  for (let i = 0; i < keys.length; i += 1) {
    const val = rec[keys[i]!];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

function formatCatalogValue(
  value: number,
  currency: string | null,
  locale: McpPlaygroundLocale
): string {
  if (currency === 'PCT') {
    const rounded = Number(value.toFixed(4));
    const frac = String(rounded).split('.')[1] ?? '';
    return `${formatDecimal(rounded, locale, Math.min(4, frac.length))}%`;
  }
  return `${formatNumber(Math.round(value), locale)} VND`;
}

function formatMarkdownItemLine(
  item: unknown,
  fallbackKey: string,
  locale: McpPlaygroundLocale
): string {
  const expertLabel = locale === 'vi' ? 'Chuyên gia' : 'Expert';
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return `- ${formatScalarForMarkdown(fallbackKey, item, locale)}`;
  }

  const rec = item as Record<string, unknown>;
  const title =
    firstNonEmptyString(rec, [
      'display_name',
      'product_name',
      'item_name',
      'offer_title',
      'name',
      'title',
      'slug',
      'item_slug',
      'product_slug',
      'store_name',
      'merchant_name',
      'store_key',
    ]) ?? 'item';
  const parts: string[] = [`**${title}**`];

  const merchant = firstNonEmptyString(rec, ['merchant_name', 'store_name']);
  if (merchant && merchant !== title) {
    parts.push(merchant);
  }
  const platform = firstNonEmptyString(rec, ['platform']);
  if (platform && !merchant) {
    parts.push(platform);
  }

  const currency =
    firstNonEmptyString(rec, ['currency'])?.toUpperCase() ?? null;
  const price = firstFiniteNumber(rec, [
    'verified_min_price_vnd',
    'verified_floor_price_vnd',
    'price_current_vnd',
    'current_price_vnd',
    'store_total_vnd',
    'items_subtotal_vnd',
    'price_vnd',
    'floor_price_vnd',
    'min_price_vnd',
  ]);
  if (price !== null) {
    parts.push(formatCatalogValue(price, currency, locale));
  }

  const stars = firstFiniteNumber(rec, [
    'bayesian_rating_5',
    'rating_5',
    'average_rating_5',
    'user_rating_5',
  ]);
  if (stars !== null && stars > 0) {
    parts.push(formatStarsText(stars, locale, 1));
  }

  const expertRaw = firstFiniteNumber(rec, [
    'expert_rating_10',
    'expert_score_10',
    'jreviews_score_10',
  ]);
  if (expertRaw !== null && expertRaw > 0) {
    const expertStars = formatExpertStarsText(expertRaw, locale);
    if (expertStars) {
      parts.push(`${expertLabel}: ${expertStars}`);
    }
  }

  const url = firstNonEmptyString(rec, [
    'offer_url',
    'canonical_citation_url',
    'citation_url',
    'inspect_citation_url',
    'url',
  ]);
  if (url) {
    parts.push(url);
  }

  const lines = [`- ${parts.join(' | ')}`];

  // Preserve nested items inside combo-cart store_groups (bounded to 8 entries).
  const nestedItems = rec.items;
  if (Array.isArray(nestedItems) && nestedItems.length > 0) {
    for (const nested of nestedItems.slice(0, 8)) {
      lines.push(`  ${formatMarkdownItemLine(nested, 'items', locale)}`);
    }
    if (nestedItems.length > 8) {
      lines.push(`  - ... (+${nestedItems.length - 8} more)`);
    }
  }

  return lines.join('\n');
}

function appendMarkdownArraySection(
  lines: string[],
  headingPrefix: string,
  key: string,
  items: readonly unknown[],
  locale: McpPlaygroundLocale
): void {
  lines.push(`${headingPrefix} ${key} (${items.length})`);
  if (items.length === 0) {
    lines.push('- (empty)');
  } else {
    for (const item of items.slice(0, 8)) {
      lines.push(formatMarkdownItemLine(item, key, locale));
    }
    if (items.length > 8) {
      lines.push(`- ... (+${items.length - 8} more)`);
    }
  }
  lines.push('');
}

function formatJsonObjectAsMarkdown(
  value: Record<string, unknown>,
  heading: string,
  locale: McpPlaygroundLocale
): string {
  const lines: string[] = [`### ${heading}`, ''];
  const entries = Object.keys(value);
  const scalarRows: string[] = [];
  const arraySections: Array<{ key: string; items: unknown[] }> = [];
  const objectSections: Array<{ key: string; obj: Record<string, unknown> }> =
    [];

  for (let i = 0; i < entries.length; i += 1) {
    const key = entries[i]!;
    if (MCP_PLAYGROUND_FORBIDDEN_KEYS.has(key)) continue;
    const val = value[key];
    if (
      val === null ||
      val === undefined ||
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean'
    ) {
      scalarRows.push(
        `- **${formatMarkdownKeyLabel(key, locale)}**: ${formatScalarForMarkdown(key, val, locale)}`
      );
    } else if (Array.isArray(val)) {
      arraySections.push({ key, items: val });
    } else if (typeof val === 'object') {
      objectSections.push({ key, obj: val as Record<string, unknown> });
    }
  }

  if (scalarRows.length > 0) {
    lines.push(...scalarRows.slice(0, 18));
    lines.push('');
  }

  for (const section of objectSections.slice(0, 6)) {
    lines.push(`#### ${section.key}`);
    const priorityKeys = [
      'price_signal',
      'current_price_percentile',
      'window_days',
      'window_min_vnd',
      'window_median_vnd',
      'window_max_vnd',
    ];
    const allSubKeys = Object.keys(section.obj);
    const orderedSubKeys = [
      ...priorityKeys.filter((k) => allSubKeys.includes(k)),
      ...allSubKeys.filter((k) => !priorityKeys.includes(k)),
    ];
    const subArrays: Array<{ key: string; items: unknown[] }> = [];
    let scalarCount = 0;
    for (const sk of orderedSubKeys) {
      if (MCP_PLAYGROUND_FORBIDDEN_KEYS.has(sk)) continue;
      const sv = section.obj[sk];
      if (
        sv === null ||
        sv === undefined ||
        typeof sv === 'string' ||
        typeof sv === 'number' ||
        typeof sv === 'boolean'
      ) {
        if (scalarCount < 24) {
          lines.push(
            `- **${formatMarkdownKeyLabel(sk, locale)}**: ${formatScalarForMarkdown(sk, sv, locale)}`
          );
          scalarCount += 1;
        }
      } else if (Array.isArray(sv)) {
        subArrays.push({ key: sk, items: sv });
      }
    }
    if (subArrays.length > 0) {
      lines.push('');
      for (const subArr of subArrays.slice(0, 4)) {
        appendMarkdownArraySection(
          lines,
          '#####',
          subArr.key,
          subArr.items,
          locale
        );
      }
    } else {
      lines.push('');
    }
  }

  for (const section of arraySections.slice(0, 6)) {
    appendMarkdownArraySection(
      lines,
      '####',
      section.key,
      section.items,
      locale
    );
  }

  return lines.join('\n').trim();
}

export function extractMcpMarkdown(
  parsed: unknown,
  toolName = 'mcp_response',
  locale: McpPlaygroundLocale = 'vi'
): string {
  if (!parsed || typeof parsed !== 'object') {
    return typeof parsed === 'string' ? parsed : '';
  }
  const record = parsed as Record<string, unknown>;

  if (record.error && typeof record.error === 'object') {
    const err = record.error as Record<string, unknown>;
    const code = err.code !== undefined ? String(err.code) : 'unknown';
    const message =
      typeof err.message === 'string' ? err.message : 'Unknown JSON-RPC error';
    return `### JSON-RPC Error (${code})\n\n${message}`;
  }

  const result = record.result;
  if (result && typeof result === 'object') {
    const resObj = result as Record<string, unknown>;
    const content = resObj.content;
    if (Array.isArray(content) && content.length > 0) {
      const blocks: string[] = [];
      for (let i = 0; i < content.length; i += 1) {
        const entry = content[i];
        if (!entry || typeof entry !== 'object') continue;
        const entryObj = entry as Record<string, unknown>;
        if (entryObj.type === 'text' && typeof entryObj.text === 'string') {
          const text = entryObj.text.trim();
          if (!text) continue;
          const maybeJson = parseSafeJson(text);
          if (maybeJson.ok && isPlainRecord(maybeJson.value)) {
            const summaryMd = maybeJson.value.summary_markdown;
            if (typeof summaryMd === 'string' && summaryMd.trim().length > 0) {
              blocks.push(summaryMd.trim().replace(/[\u2013\u2014]/g, '-'));
            } else {
              blocks.push(
                formatJsonObjectAsMarkdown(maybeJson.value, toolName, locale)
              );
            }
          } else {
            blocks.push(text);
          }
        }
      }
      if (blocks.length > 0) {
        return blocks.join('\n\n');
      }
    }
    if (isPlainRecord(resObj.structuredContent)) {
      return formatJsonObjectAsMarkdown(
        resObj.structuredContent,
        toolName,
        locale
      );
    }
    return formatJsonObjectAsMarkdown(
      resObj as Record<string, unknown>,
      toolName,
      locale
    );
  }

  return formatJsonObjectAsMarkdown(record, toolName, locale);
}

export function parseMcpRpcResponse(
  rawText: string,
  statusCode: number,
  latencyMs: number | null,
  options?: {
    readonly truncated?: boolean;
    readonly byteLength?: number;
    readonly locale?: McpPlaygroundLocale;
    readonly toolName?: string;
  }
): ParsedMcpResponse {
  const locale = options?.locale ?? 'vi';
  const copy = MCP_PLAYGROUND_COPY[locale];
  const toolName = options?.toolName ?? 'mcp_tool';
  const safeStatus =
    Number.isFinite(statusCode) && statusCode >= 0 ? Math.trunc(statusCode) : 0;
  const httpOk = safeStatus >= 200 && safeStatus < 300;
  const byteLength = options?.byteLength ?? utf8ByteLength(rawText);
  const truncated = Boolean(
    options?.truncated || byteLength > MCP_PLAYGROUND_MAX_RESPONSE_BYTES
  );
  const boundedText = truncated
    ? sliceUtf8ToMaxBytes(rawText, MCP_PLAYGROUND_MAX_RESPONSE_BYTES)
    : rawText;

  if (!boundedText.trim()) {
    return {
      ok: false,
      statusCode: safeStatus,
      httpOk,
      isToolError: false,
      isToolNotFound: false,
      latencyMs,
      byteLength,
      truncated,
      errorKind: 'invalid_json',
      errorMessage: copy.statusInvalidJson,
      rawJson: JSON.stringify({ status: safeStatus, body: null }, null, 2),
      markdown: `### HTTP ${safeStatus}\n\n${copy.statusInvalidJson}`,
    };
  }

  if (truncated) {
    return {
      ok: false,
      statusCode: safeStatus,
      httpOk,
      isToolError: false,
      isToolNotFound: false,
      latencyMs,
      byteLength,
      truncated: true,
      errorKind: 'too_large',
      errorMessage: copy.truncatedNotice,
      rawJson:
        boundedText.slice(0, MCP_PLAYGROUND_MAX_PRETTY_CHARS) +
        '\n... (truncated)',
      markdown: `### HTTP ${safeStatus}\n\n${copy.truncatedNotice}`,
    };
  }

  const candidate = unwrapSseJsonPayload(boundedText);
  const parsed = parseSafeJson(candidate);
  if (!parsed.ok) {
    const safePreview = boundedText.slice(0, MCP_PLAYGROUND_MAX_PRETTY_CHARS);
    return {
      ok: false,
      statusCode: safeStatus,
      httpOk,
      isToolError: false,
      isToolNotFound: false,
      latencyMs,
      byteLength,
      truncated: false,
      errorKind: 'invalid_json',
      errorMessage: copy.statusInvalidJson,
      rawJson: JSON.stringify(
        { status: safeStatus, body: safePreview },
        null,
        2
      ),
      markdown: `### HTTP ${safeStatus}\n\n${copy.statusInvalidJson}\n\n\`\`\`\n${safePreview.slice(0, 1000)}\n\`\`\``,
    };
  }

  const pretty = JSON.stringify(parsed.value, null, 2);
  const cappedPretty =
    pretty.length > MCP_PLAYGROUND_MAX_PRETTY_CHARS
      ? `${pretty.slice(0, MCP_PLAYGROUND_MAX_PRETTY_CHARS)}\n... (truncated)`
      : pretty;

  const isRpcError =
    isPlainRecord(parsed.value) &&
    parsed.value.error !== undefined &&
    parsed.value.error !== null;
  const isResultError =
    isPlainRecord(parsed.value) &&
    isPlainRecord(parsed.value.result) &&
    parsed.value.result.isError === true;
  const isToolError = isRpcError || isResultError;
  const toolNotFound = isToolNotFoundResponse(parsed.value);

  const errorMessage = toolNotFound
    ? copy.toolNotFoundTitle
    : isRpcError && isPlainRecord(parsed.value.error)
      ? typeof parsed.value.error.message === 'string'
        ? parsed.value.error.message
        : copy.statusError
      : isResultError
        ? copy.statusError
        : null;

  return {
    ok: httpOk && !isToolError,
    statusCode: safeStatus,
    httpOk,
    isToolError,
    isToolNotFound: toolNotFound,
    latencyMs,
    byteLength,
    truncated: false,
    errorKind: null,
    errorMessage,
    rawJson: cappedPretty,
    markdown: extractMcpMarkdown(parsed.value, toolName, locale),
  };
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<{
  readonly text: string;
  readonly byteLength: number;
  readonly truncated: boolean;
}> {
  const rawContentLength = response.headers?.get?.('content-length');
  if (typeof rawContentLength === 'string' && rawContentLength.trim()) {
    const declared = Number(rawContentLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      cancelUnreadResponseBody(response);
      return { text: '', byteLength: declared, truncated: true };
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        if (signal.aborted) {
          cancelStreamReaderBestEffort(reader);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          throw err;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          const remaining = maxBytes - (totalBytes - value.byteLength);
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
          }
          cancelStreamReaderBestEffort(reader);
          const combined = new Uint8Array(maxBytes);
          let offset = 0;
          for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.byteLength;
          }
          const decoded = new TextDecoder('utf-8', { fatal: false }).decode(
            combined.subarray(0, offset)
          );
          return { text: decoded, byteLength: totalBytes, truncated: true };
        }
        chunks.push(value);
      }
    } finally {
      releaseStreamReaderLockBestEffort(reader);
    }
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(combined);
    return { text: decoded, byteLength: totalBytes, truncated: false };
  }

  const text = await response.text();
  const byteLength = utf8ByteLength(text);
  if (byteLength > maxBytes) {
    return {
      text: sliceUtf8ToMaxBytes(text, maxBytes),
      byteLength,
      truncated: true,
    };
  }
  return { text, byteLength, truncated: false };
}

export async function executeMcpPlaygroundCall(options: {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly locale: McpPlaygroundLocale;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly requestId?: number | string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): Promise<ParsedMcpResponse> {
  const {
    toolName,
    args,
    locale,
    endpoint = MCP_PLAYGROUND_ENDPOINT,
    timeoutMs = MCP_PLAYGROUND_TIMEOUT_MS,
    maxBytes = MCP_PLAYGROUND_MAX_RESPONSE_BYTES,
    requestId = 1,
    signal,
    fetchImpl = fetch,
    now = () => performance.now(),
  } = options;
  const copy = MCP_PLAYGROUND_COPY[locale];

  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = false;

  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort();
  };

  if (signal) {
    if (signal.aborted) {
      return {
        ok: false,
        statusCode: 0,
        httpOk: false,
        isToolError: false,
        isToolNotFound: false,
        latencyMs: null,
        byteLength: 0,
        truncated: false,
        errorKind: 'aborted',
        errorMessage: null,
        rawJson: '',
        markdown: '',
      };
    }
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(1, timeoutMs)
  );

  const start = now();
  try {
    const body = JSON.stringify(
      buildMcpJsonRpcRequest(toolName, args, requestId)
    );
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body,
      signal: controller.signal,
    });

    const { text, byteLength, truncated } = await readBoundedText(
      response,
      maxBytes,
      controller.signal
    );
    const latencyMs = Math.max(0, Math.round(now() - start));
    return parseMcpRpcResponse(text, response.status, latencyMs, {
      truncated,
      byteLength,
      locale,
      toolName,
    });
  } catch (err) {
    const isAbort =
      timedOut ||
      callerAborted ||
      (typeof err === 'object' &&
        err !== null &&
        'name' in err &&
        (err as { name?: unknown }).name === 'AbortError');
    if (timedOut) {
      return {
        ok: false,
        statusCode: 0,
        httpOk: false,
        isToolError: false,
        isToolNotFound: false,
        latencyMs: Math.max(0, Math.round(now() - start)),
        byteLength: 0,
        truncated: false,
        errorKind: 'timeout',
        errorMessage: copy.statusTimeout,
        rawJson: JSON.stringify(
          { error: copy.statusTimeout, timeoutMs },
          null,
          2
        ),
        markdown: `### ${copy.statusTimeout}\n\n${copy.argsHint}`,
      };
    }
    if (isAbort) {
      return {
        ok: false,
        statusCode: 0,
        httpOk: false,
        isToolError: false,
        isToolNotFound: false,
        latencyMs: null,
        byteLength: 0,
        truncated: false,
        errorKind: 'aborted',
        errorMessage: null,
        rawJson: '',
        markdown: '',
      };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      statusCode: 0,
      httpOk: false,
      isToolError: false,
      isToolNotFound: false,
      latencyMs: null,
      byteLength: 0,
      truncated: false,
      errorKind: 'network_error',
      errorMessage: copy.statusNetworkError,
      rawJson: JSON.stringify(
        { error: copy.statusNetworkError, details: detail },
        null,
        2
      ),
      markdown: `### ${copy.statusNetworkError}\n\n${detail}`,
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onCallerAbort);
    }
  }
}

export async function copyMcpTextSafe(
  text: string,
  clipboard?: { writeText?: (value: string) => Promise<void> } | null
): Promise<boolean> {
  if (typeof text !== 'string' || !text) return false;
  const target =
    clipboard !== undefined
      ? clipboard
      : typeof navigator !== 'undefined'
        ? navigator.clipboard
        : null;
  if (!target || typeof target.writeText !== 'function') {
    return false;
  }
  try {
    await target.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function buildAiDigestInspectorUrl(options: {
  readonly format?: unknown;
  readonly locale?: unknown;
  readonly limit?: unknown;
  readonly category?: unknown;
}):
  | {
      readonly ok: true;
      readonly url: string;
      readonly canonicalUrl: string;
      readonly format: AiDigestInspectorFormat;
      readonly locale: McpPlaygroundLocale;
      readonly limit: number;
      readonly category: string | null;
    }
  | { readonly ok: false; readonly error: string } {
  const rawFormat = options.format === undefined ? 'json' : options.format;
  if (rawFormat !== 'json' && rawFormat !== 'markdown') {
    return { ok: false, error: 'INVALID_FORMAT' };
  }

  const rawLocale = options.locale === undefined ? 'vi' : options.locale;
  if (rawLocale !== 'vi' && rawLocale !== 'en') {
    return { ok: false, error: 'INVALID_LOCALE' };
  }

  const rawLimit =
    options.limit === undefined
      ? AI_DIGEST_INSPECTOR_DEFAULT_LIMIT
      : options.limit;
  if (
    typeof rawLimit !== 'number' ||
    !Number.isInteger(rawLimit) ||
    rawLimit < AI_DIGEST_INSPECTOR_MIN_LIMIT ||
    rawLimit > AI_DIGEST_INSPECTOR_MAX_LIMIT
  ) {
    return { ok: false, error: 'INVALID_LIMIT' };
  }

  let safeCategory: string | null = null;
  if (options.category !== undefined && options.category !== null) {
    if (typeof options.category !== 'string') {
      return { ok: false, error: 'INVALID_CATEGORY' };
    }
    const trimmed = options.category.trim().toLowerCase();
    if (trimmed.length > 0) {
      if (
        HAS_CONTROL_CHAR_RE.test(trimmed) ||
        HAS_LONE_SURROGATE_RE.test(trimmed) ||
        MCP_PLAYGROUND_FORBIDDEN_KEYS.has(trimmed) ||
        !SAFE_CATEGORY_SLUG_RE.test(trimmed)
      ) {
        return { ok: false, error: 'INVALID_CATEGORY' };
      }
      safeCategory = trimmed;
    }
  }

  const params = new URLSearchParams();
  params.set('format', rawFormat);
  params.set('locale', rawLocale);
  if (safeCategory) {
    params.set('category', safeCategory);
  }
  params.set('limit', String(rawLimit));

  const query = params.toString();
  const url = `${AI_DIGEST_INSPECTOR_PATH}?${query}`;
  const canonicalUrl = `${AI_DIGEST_INSPECTOR_CANONICAL_ORIGIN}${url}`;
  return {
    ok: true,
    url,
    canonicalUrl,
    format: rawFormat,
    locale: rawLocale,
    limit: rawLimit,
    category: safeCategory,
  };
}

export function formatAiDigestCurlSnippet(options: {
  readonly format?: unknown;
  readonly locale?: unknown;
  readonly limit?: unknown;
  readonly category?: unknown;
}): string {
  const built = buildAiDigestInspectorUrl(options);
  const target = built.ok
    ? built.canonicalUrl
    : `${AI_DIGEST_INSPECTOR_CANONICAL_ORIGIN}${AI_DIGEST_INSPECTOR_PATH}?format=json&locale=vi&limit=${AI_DIGEST_INSPECTOR_DEFAULT_LIMIT}`;
  const acceptHeader =
    built.ok && built.format === 'markdown'
      ? 'text/markdown, text/plain'
      : 'application/json';
  return [
    `curl -sS -X GET '${escapeShellSingleQuoted(target)}' \\`,
    `  -H 'Accept: ${acceptHeader}'`,
  ].join('\n');
}

function sanitizeFreshnessHeader(
  raw: string | null | undefined
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 64 ||
    HAS_CONTROL_CHAR_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    !PRINTABLE_ASCII_HEADER_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function parseAiDigestInspectorResponse(
  rawText: string,
  statusCode: number,
  latencyMs: number | null,
  options: {
    readonly format: AiDigestInspectorFormat;
    readonly locale: McpPlaygroundLocale;
    readonly limit: number;
    readonly requestUrl: string;
    readonly freshness?: string | null;
    readonly truncated?: boolean;
    readonly byteLength?: number;
  }
): ParsedAiDigestResponse {
  const { format, locale, limit, requestUrl } = options;
  const copy = MCP_PLAYGROUND_COPY[locale];
  const safeStatus =
    Number.isFinite(statusCode) && statusCode >= 0 ? Math.trunc(statusCode) : 0;
  const httpOk = safeStatus >= 200 && safeStatus < 300;
  const byteLength = options.byteLength ?? utf8ByteLength(rawText);
  const truncated = Boolean(
    options.truncated || byteLength > MCP_PLAYGROUND_MAX_RESPONSE_BYTES
  );
  const boundedText = truncated
    ? sliceUtf8ToMaxBytes(rawText, MCP_PLAYGROUND_MAX_RESPONSE_BYTES)
    : rawText;
  const freshness = sanitizeFreshnessHeader(options.freshness);

  if (truncated) {
    return {
      ok: false,
      statusCode: safeStatus,
      httpOk,
      format,
      locale,
      limit,
      requestUrl,
      freshness,
      latencyMs,
      byteLength,
      truncated: true,
      errorKind: 'too_large',
      errorMessage: copy.digestTruncatedNotice,
      output:
        sanitizeLoneSurrogates(boundedText).slice(
          0,
          MCP_PLAYGROUND_MAX_PRETTY_CHARS
        ) + '\n... (truncated)',
    };
  }

  if (!boundedText.trim()) {
    return {
      ok: false,
      statusCode: safeStatus,
      httpOk,
      format,
      locale,
      limit,
      requestUrl,
      freshness,
      latencyMs,
      byteLength,
      truncated: false,
      errorKind: format === 'json' ? 'invalid_json' : 'network_error',
      errorMessage:
        format === 'json' ? copy.statusInvalidJson : copy.statusError,
      output: '',
    };
  }

  if (format === 'json' || !httpOk) {
    const parsed = parseSafeJson(boundedText);
    if (parsed.ok) {
      const pretty = JSON.stringify(parsed.value, null, 2);
      const capped =
        pretty.length > MCP_PLAYGROUND_MAX_PRETTY_CHARS
          ? `${pretty.slice(0, MCP_PLAYGROUND_MAX_PRETTY_CHARS)}\n... (truncated)`
          : pretty;
      return {
        ok: httpOk,
        statusCode: safeStatus,
        httpOk,
        format,
        locale,
        limit,
        requestUrl,
        freshness,
        latencyMs,
        byteLength,
        truncated: false,
        errorKind: null,
        errorMessage: httpOk ? null : copy.statusError,
        output: capped,
      };
    }
    if (format === 'json') {
      return {
        ok: false,
        statusCode: safeStatus,
        httpOk,
        format,
        locale,
        limit,
        requestUrl,
        freshness,
        latencyMs,
        byteLength,
        truncated: false,
        errorKind: 'invalid_json',
        errorMessage: copy.statusInvalidJson,
        output: JSON.stringify(
          {
            status: safeStatus,
            body: sanitizeLoneSurrogates(boundedText).slice(
              0,
              MCP_PLAYGROUND_MAX_PRETTY_CHARS
            ),
          },
          null,
          2
        ),
      };
    }
  }

  const normalizedMarkdown = sanitizeLoneSurrogates(boundedText).replace(
    /[\u2013\u2014]/g,
    '-'
  );
  const cappedMarkdown =
    normalizedMarkdown.length > MCP_PLAYGROUND_MAX_PRETTY_CHARS
      ? `${normalizedMarkdown.slice(0, MCP_PLAYGROUND_MAX_PRETTY_CHARS)}\n... (truncated)`
      : normalizedMarkdown;

  return {
    ok: httpOk,
    statusCode: safeStatus,
    httpOk,
    format,
    locale,
    limit,
    requestUrl,
    freshness,
    latencyMs,
    byteLength,
    truncated: false,
    errorKind: null,
    errorMessage: httpOk ? null : copy.statusError,
    output: cappedMarkdown,
  };
}

export async function executeAiDigestInspectorCall(options: {
  readonly format?: unknown;
  readonly locale?: unknown;
  readonly limit?: unknown;
  readonly category?: unknown;
  readonly uiLocale?: McpPlaygroundLocale;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): Promise<ParsedAiDigestResponse> {
  const fallbackLocale: McpPlaygroundLocale =
    options.uiLocale === 'en' ? 'en' : options.locale === 'en' ? 'en' : 'vi';
  const copy = MCP_PLAYGROUND_COPY[fallbackLocale];
  const built = buildAiDigestInspectorUrl({
    format: options.format,
    locale: options.locale,
    limit: options.limit,
    category: options.category,
  });

  if (!built.ok) {
    return {
      ok: false,
      statusCode: 0,
      httpOk: false,
      format: options.format === 'markdown' ? 'markdown' : 'json',
      locale: fallbackLocale,
      limit: AI_DIGEST_INSPECTOR_DEFAULT_LIMIT,
      requestUrl: AI_DIGEST_INSPECTOR_PATH,
      freshness: null,
      latencyMs: null,
      byteLength: 0,
      truncated: false,
      errorKind: 'invalid_query',
      errorMessage: copy.digestInvalidQuery,
      output: JSON.stringify(
        { error: copy.digestInvalidQuery, code: built.error },
        null,
        2
      ),
    };
  }

  const {
    timeoutMs = MCP_PLAYGROUND_TIMEOUT_MS,
    maxBytes = MCP_PLAYGROUND_MAX_RESPONSE_BYTES,
    signal,
    fetchImpl = fetch,
    now = () => performance.now(),
  } = options;

  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = false;

  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort();
  };

  if (signal) {
    if (signal.aborted) {
      return {
        ok: false,
        statusCode: 0,
        httpOk: false,
        format: built.format,
        locale: built.locale,
        limit: built.limit,
        requestUrl: built.url,
        freshness: null,
        latencyMs: null,
        byteLength: 0,
        truncated: false,
        errorKind: 'aborted',
        errorMessage: null,
        output: '',
      };
    }
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(1, timeoutMs)
  );

  const start = now();
  try {
    const response = await fetchImpl(built.url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept:
          built.format === 'markdown'
            ? 'text/markdown, text/plain'
            : 'application/json',
      },
      signal: controller.signal,
    });

    const { text, byteLength, truncated } = await readBoundedText(
      response,
      maxBytes,
      controller.signal
    );
    const latencyMs = Math.max(0, Math.round(now() - start));
    const freshness = response.headers?.get?.('x-rate-data-freshness') ?? null;
    return parseAiDigestInspectorResponse(text, response.status, latencyMs, {
      format: built.format,
      locale: built.locale,
      limit: built.limit,
      requestUrl: built.url,
      freshness,
      truncated,
      byteLength,
    });
  } catch (err) {
    const isAbort =
      timedOut ||
      callerAborted ||
      (typeof err === 'object' &&
        err !== null &&
        'name' in err &&
        (err as { name?: unknown }).name === 'AbortError');
    if (timedOut) {
      return {
        ok: false,
        statusCode: 0,
        httpOk: false,
        format: built.format,
        locale: built.locale,
        limit: built.limit,
        requestUrl: built.url,
        freshness: null,
        latencyMs: Math.max(0, Math.round(now() - start)),
        byteLength: 0,
        truncated: false,
        errorKind: 'timeout',
        errorMessage: copy.statusTimeout,
        output: JSON.stringify(
          { error: copy.statusTimeout, timeoutMs },
          null,
          2
        ),
      };
    }
    if (isAbort) {
      return {
        ok: false,
        statusCode: 0,
        httpOk: false,
        format: built.format,
        locale: built.locale,
        limit: built.limit,
        requestUrl: built.url,
        freshness: null,
        latencyMs: null,
        byteLength: 0,
        truncated: false,
        errorKind: 'aborted',
        errorMessage: null,
        output: '',
      };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      statusCode: 0,
      httpOk: false,
      format: built.format,
      locale: built.locale,
      limit: built.limit,
      requestUrl: built.url,
      freshness: null,
      latencyMs: null,
      byteLength: 0,
      truncated: false,
      errorKind: 'network_error',
      errorMessage: copy.statusNetworkError,
      output: JSON.stringify(
        { error: copy.statusNetworkError, details: detail },
        null,
        2
      ),
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onCallerAbort);
    }
  }
}

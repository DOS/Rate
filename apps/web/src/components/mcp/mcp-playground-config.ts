import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/canonical-category-slugs';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  sanitizeLoneSurrogates,
  setOwnProperty,
  sliceUtf16Safe,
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
  | 'advise_buy_or_wait'
  | 'get_22_store_offers_and_price_truth'
  | 'compare_devices_by_use_case'
  | 'calculate_effective_price'
  | 'get_chain_branches'
  | 'get_place_location_facets'
  | 'get_item_relations'
  | 'get_bank_type_facets'
  | 'search_verified_businesses'
  | 'get_business_profile'
  | 'get_merchant_trust_profile'
  | 'get_category_leaderboard'
  | 'get_reviewer_profile'
  | 'get_item_review_highlights';

export type McpToolPresetGroupId =
  'discovery' | 'deals' | 'trust' | 'ecosystem';

export interface McpToolPresetGroup {
  readonly id: McpToolPresetGroupId;
  readonly label: Readonly<Record<McpPlaygroundLocale, string>>;
}

export type McpPlaygroundMode = 'tools' | 'prompts' | 'resources';

export interface McpPromptArgumentSpec {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
}

export interface McpListedPrompt {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly arguments: readonly McpPromptArgumentSpec[];
}

export interface McpListedResource {
  readonly uri: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly mimeType: string;
}

export interface McpListedResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly mimeType: string;
}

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
  readonly category: CanonicalCategorySlug | null;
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
  readonly group: McpToolPresetGroupId;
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
  readonly digestCategoryLabel: string;
  readonly digestCategoryAriaLabel: string;
  readonly digestCategoryAllLabel: string;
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
  readonly modeTabsAriaLabel: string;
  readonly modeTabTools: string;
  readonly modeTabPrompts: string;
  readonly modeTabResources: string;
  readonly promptsListLabel: string;
  readonly promptsLoadButton: string;
  readonly promptsLoadingButton: string;
  readonly promptsEmptyTitle: string;
  readonly promptsEmptyBody: string;
  readonly promptsArgsLabel: string;
  readonly promptsArgsHint: string;
  readonly promptsRunButton: string;
  readonly promptsRunningButton: string;
  readonly promptsCopyCurlAriaLabel: string;
  readonly promptsCopyOutputAriaLabel: string;
  readonly promptsRequiredBadge: string;
  readonly promptsOptionalBadge: string;
  readonly promptsListError: string;
  readonly promptsLoadedAnnouncement: string;
  readonly resourcesListLabel: string;
  readonly resourcesTemplatesLabel: string;
  readonly resourcesTemplatesHint: string;
  readonly resourcesLoadButton: string;
  readonly resourcesLoadingButton: string;
  readonly resourcesEmptyTitle: string;
  readonly resourcesEmptyBody: string;
  readonly resourcesUriLabel: string;
  readonly resourcesUriPlaceholder: string;
  readonly resourcesUriHint: string;
  readonly resourcesUriInvalid: string;
  readonly resourcesRunButton: string;
  readonly resourcesRunningButton: string;
  readonly resourcesCopyCurlAriaLabel: string;
  readonly resourcesCopyOutputAriaLabel: string;
  readonly resourcesListError: string;
  readonly resourcesLoadedAnnouncement: string;
  readonly tabText: string;
  readonly completionButton: string;
  readonly completionLoadingButton: string;
  readonly completionSuggestionsLabel: string;
  readonly completionArgLabel: string;
  readonly completionQueryLabel: string;
  readonly completionQueryPlaceholder: string;
  readonly completionEmpty: string;
  readonly completionNotSupported: string;
  readonly completionError: string;
  readonly completionAppliedAnnouncement: string;
  readonly completionLoadedAnnouncement: string;
  readonly completionCopyCurlAriaLabel: string;
  readonly completionCurlHeading: string;
  readonly completionHasMoreHint: string;
  readonly completionPlaceholderHint: string;
  readonly completionContextLabel: string;
  readonly completionContextEmpty: string;
  readonly completionApplyAndRunButton: string;
  readonly completionApplyAndRunAriaPrefix: string;
  readonly completionAppliedAndRunningAnnouncement: string;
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

export type McpCompletionRef =
  | {
      readonly type: 'ref/prompt';
      readonly name: string;
    }
  | {
      readonly type: 'ref/resource';
      readonly uri: string;
    };

export interface McpCompletionResult {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly values: readonly string[];
  readonly total: number | null;
  readonly hasMore: boolean;
  readonly methodNotFound: boolean;
  readonly latencyMs: number | null;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly errorKind: McpResponseErrorKind;
  readonly errorMessage: string | null;
}

export interface McpJsonRpcGenericRequest {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly method:
    | 'tools/call'
    | 'prompts/list'
    | 'prompts/get'
    | 'resources/list'
    | 'resources/templates/list'
    | 'resources/read'
    | 'completion/complete';
  readonly params: Record<string, unknown>;
}

export const MCP_PLAYGROUND_ENDPOINT = '/api/mcp';
export const MCP_PLAYGROUND_CANONICAL_URL = MCP_CANONICAL_ENDPOINT_URL;
export const MCP_PLAYGROUND_MODES: readonly McpPlaygroundMode[] = [
  'tools',
  'prompts',
  'resources',
];
export const MCP_TOOL_PRESET_GROUPS: readonly McpToolPresetGroup[] = [
  {
    id: 'discovery',
    label: {
      vi: 'Khám phá & Xếp hạng',
      en: 'Discovery & Rankings',
    },
  },
  {
    id: 'deals',
    label: {
      vi: 'Deal, Giá & Giỏ hàng',
      en: 'Deals, Pricing & Cart',
    },
  },
  {
    id: 'trust',
    label: {
      vi: 'Uy tín, Đánh giá & Xuất xứ',
      en: 'Trust, Reviews & Origin',
    },
  },
  {
    id: 'ecosystem',
    label: {
      vi: 'Địa điểm, Chuỗi & Doanh nghiệp',
      en: 'Places, Chains & Businesses',
    },
  },
];
export const AI_DIGEST_INSPECTOR_PATH = '/api/v1/rate/ai-digest';
export const AI_DIGEST_INSPECTOR_CANONICAL_ORIGIN = 'https://rate.vn';
export const AI_DIGEST_INSPECTOR_DEFAULT_LIMIT = 5;
export const AI_DIGEST_INSPECTOR_MIN_LIMIT = 1;
export const AI_DIGEST_INSPECTOR_MAX_LIMIT = 20;
export const AI_DIGEST_INSPECTOR_FORMATS: readonly AiDigestInspectorFormat[] = [
  'json',
  'markdown',
];
export const AI_DIGEST_INSPECTOR_CATEGORIES: readonly CanonicalCategorySlug[] =
  ALL_CANONICAL_CATEGORY_SLUGS;
export const MCP_RESOURCE_URI_MAX_LENGTH = 264;
export const MCP_PROMPT_NAME_MAX_LENGTH = 64;
export const MCP_COMPLETION_MAX_QUERY_LENGTH = 128;
export const MCP_COMPLETION_MAX_RESPONSE_BYTES = 65_536;
export const MCP_COMPLETION_MAX_VALUES = 20;
export const MCP_COMPLETION_MAX_VALUE_LENGTH = 200;
export const MCP_COMPLETION_TIMEOUT_MS = 8_000;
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
const SAFE_PROMPT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_COMPLETION_ARG_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const METHOD_NOT_FOUND_TEXT_RE = /method not found/i;
const MCP_RESOURCE_URI_SYNTAX_RE =
  /^rate:\/\/[a-z0-9][a-z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*$/;
const MCP_ORIGIN_RESOURCE_TEMPLATE_URI = 'rate://origin/{code}';
const MCP_ORIGIN_RESOURCE_URI_SYNTAX_RE =
  /^rate:\/\/origin\/[a-zA-Z0-9._-](?:[a-zA-Z0-9._-]|%2[fF])*$/;
const MCP_RESOURCE_TEMPLATE_URI_RE =
  /^rate:\/\/[a-z0-9][a-z0-9._-]*(?:\/(?:[a-zA-Z0-9._-]|\{[a-zA-Z][a-zA-Z0-9_]*\})+)+$/;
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
      'Máy chủ hiện tại chưa đăng ký công cụ này. Bạn có thể chọn một trong 21 công cụ mẫu đang hoạt động ngay bên trên.',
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
    digestCategoryLabel: 'Danh mục',
    digestCategoryAriaLabel: 'Lọc ai-digest theo 38 danh mục chuẩn',
    digestCategoryAllLabel: 'Tất cả danh mục (38)',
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
      'Tham số ai-digest không hợp lệ. Chỉ chấp nhận format json/markdown, locale vi/en, category chuẩn và limit từ 1 đến 20.',
    digestCopiedCurlAnnouncement: 'Đã sao chép lệnh cURL ai-digest.',
    digestCopiedOutputAnnouncement: 'Đã sao chép nội dung ai-digest.',
    digestTruncatedNotice:
      'Phản hồi ai-digest vượt quá giới hạn an toàn 1 MB nên đã được cắt gọn.',
    modeTabsAriaLabel: 'Chọn chế độ thử nghiệm MCP',
    modeTabTools: 'Công cụ (21)',
    modeTabPrompts: 'Prompts (prompts/get)',
    modeTabResources: 'Resources (resources/read)',
    promptsListLabel: 'Danh sách Prompt từ máy chủ (prompts/list)',
    promptsLoadButton: 'Tải danh sách prompt',
    promptsLoadingButton: 'Đang tải...',
    promptsEmptyTitle: 'Chưa tải danh sách prompt',
    promptsEmptyBody:
      'Bấm "Tải danh sách prompt" để truy vấn động các prompt hiện có từ /api/mcp (prompts/list).',
    promptsArgsLabel: 'Tham số Prompt JSON (params.arguments)',
    promptsArgsHint:
      'Kiểm tra nhanh prompts/get với tham số JSON hợp lệ, giới hạn 15 giây và tối đa 1 MB.',
    promptsRunButton: 'Chạy prompt',
    promptsRunningButton: 'Đang gọi...',
    promptsCopyCurlAriaLabel: 'Sao chép lệnh cURL prompts/get JSON-RPC 2.0',
    promptsCopyOutputAriaLabel: 'Sao chép kết quả prompts/get',
    promptsRequiredBadge: 'Bắt buộc',
    promptsOptionalBadge: 'Tùy chọn',
    promptsListError:
      'Không thể tải danh sách prompt từ /api/mcp. Bạn vẫn có thể bấm thử lại.',
    promptsLoadedAnnouncement: 'Đã tải danh sách prompt từ máy chủ.',
    resourcesListLabel: 'Tài nguyên tĩnh (resources/list)',
    resourcesTemplatesLabel: 'Mẫu tài nguyên động (resources/templates/list)',
    resourcesTemplatesHint:
      'Chọn một mẫu bên dưới để điền sẵn vào ô URI, sau đó thay các tham số {slug} rồi bấm Đọc tài nguyên.',
    resourcesLoadButton: 'Tải danh sách tài nguyên',
    resourcesLoadingButton: 'Đang tải...',
    resourcesEmptyTitle: 'Chưa tải danh sách tài nguyên',
    resourcesEmptyBody:
      'Bấm "Tải danh sách tài nguyên" để truy vấn động resources/list và resources/templates/list từ /api/mcp.',
    resourcesUriLabel: 'URI tài nguyên (params.uri)',
    resourcesUriPlaceholder: 'rate://llms.txt',
    resourcesUriHint:
      'Chỉ chấp nhận URI bắt đầu bằng rate:// (tối đa 264 ký tự, không có ký tự điều khiển).',
    resourcesUriInvalid:
      'URI không hợp lệ. Vui lòng dùng URI rate:// hợp lệ (và thay thế mọi biến {slug} nếu chọn từ template).',
    resourcesRunButton: 'Đọc tài nguyên',
    resourcesRunningButton: 'Đang đọc...',
    resourcesCopyCurlAriaLabel:
      'Sao chép lệnh cURL resources/read JSON-RPC 2.0',
    resourcesCopyOutputAriaLabel: 'Sao chép kết quả resources/read',
    resourcesListError:
      'Không thể tải danh sách tài nguyên từ /api/mcp. Bạn vẫn có thể nhập URI thủ công hoặc thử lại.',
    resourcesLoadedAnnouncement: 'Đã tải danh sách tài nguyên từ máy chủ.',
    tabText: 'Nội dung',
    completionButton: 'Gợi ý',
    completionLoadingButton: 'Đang gợi ý...',
    completionSuggestionsLabel: 'Gợi ý tự động (completion/complete)',
    completionArgLabel: 'Tham số gợi ý',
    completionQueryLabel: 'Từ khóa tiền tố',
    completionQueryPlaceholder: 'Nhập tiền tố, ví dụ: iphone',
    completionEmpty: 'Không tìm thấy gợi ý phù hợp.',
    completionNotSupported:
      'Máy chủ hiện tại chưa bật completion/complete (-32601). Bạn vẫn có thể nhập giá trị thủ công.',
    completionError:
      'Không thể tải gợi ý tự động. Bạn vẫn có thể nhập giá trị thủ công.',
    completionAppliedAnnouncement: 'Đã áp dụng gợi ý',
    completionLoadedAnnouncement: 'Đã tải gợi ý tự động',
    completionCopyCurlAriaLabel:
      'Sao chép lệnh cURL completion/complete JSON-RPC 2.0',
    completionCurlHeading: 'cURL (completion/complete)',
    completionHasMoreHint:
      'Đang hiển thị các gợi ý đầu tiên. Nhập thêm ký tự để thu hẹp.',
    completionPlaceholderHint:
      'Chọn một mẫu tài nguyên động để bật gợi ý tự động cho biến {slug}.',
    completionContextLabel: 'Ngữ cảnh gửi kèm',
    completionContextEmpty: 'Không có ngữ cảnh phụ',
    completionApplyAndRunButton: 'Áp dụng & chạy prompt',
    completionApplyAndRunAriaPrefix: 'Áp dụng gợi ý và chạy prompt',
    completionAppliedAndRunningAnnouncement:
      'Đã áp dụng gợi ý và đang chạy prompt',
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
      'The current server has not registered this tool yet. Try one of the 21 live tool presets above.',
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
    digestCategoryLabel: 'Category',
    digestCategoryAriaLabel: 'Filter ai-digest by 38 canonical categories',
    digestCategoryAllLabel: 'All categories (38)',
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
      'Invalid ai-digest query parameters. Expected format json/markdown, locale vi/en, canonical category slug, and limit between 1 and 20.',
    digestCopiedCurlAnnouncement: 'Copied ai-digest cURL command.',
    digestCopiedOutputAnnouncement: 'Copied ai-digest response.',
    digestTruncatedNotice:
      'The ai-digest response exceeded the 1 MB browser safety cap and was truncated.',
    modeTabsAriaLabel: 'Select MCP playground mode',
    modeTabTools: 'Tools (21)',
    modeTabPrompts: 'Prompts (prompts/get)',
    modeTabResources: 'Resources (resources/read)',
    promptsListLabel: 'Server prompts (prompts/list)',
    promptsLoadButton: 'Load prompts',
    promptsLoadingButton: 'Loading...',
    promptsEmptyTitle: 'No prompt list loaded yet',
    promptsEmptyBody:
      'Click "Load prompts" to fetch available prompts dynamically from /api/mcp (prompts/list).',
    promptsArgsLabel: 'Prompt JSON Arguments (params.arguments)',
    promptsArgsHint:
      'Test prompts/get live with valid JSON arguments, 15s timeout, and 1 MB safety cap.',
    promptsRunButton: 'Run prompt',
    promptsRunningButton: 'Running...',
    promptsCopyCurlAriaLabel: 'Copy prompts/get JSON-RPC 2.0 cURL command',
    promptsCopyOutputAriaLabel: 'Copy prompts/get response output',
    promptsRequiredBadge: 'Required',
    promptsOptionalBadge: 'Optional',
    promptsListError:
      'Could not load prompt list from /api/mcp. You can retry loading.',
    promptsLoadedAnnouncement: 'Loaded prompt list from server.',
    resourcesListLabel: 'Static resources (resources/list)',
    resourcesTemplatesLabel:
      'Dynamic resource templates (resources/templates/list)',
    resourcesTemplatesHint:
      'Pick a template below to prefill the URI input, replace any {slug} placeholder, then click Read resource.',
    resourcesLoadButton: 'Load resources',
    resourcesLoadingButton: 'Loading...',
    resourcesEmptyTitle: 'No resource list loaded yet',
    resourcesEmptyBody:
      'Click "Load resources" to fetch resources/list and resources/templates/list dynamically from /api/mcp.',
    resourcesUriLabel: 'Resource URI (params.uri)',
    resourcesUriPlaceholder: 'rate://llms.txt',
    resourcesUriHint:
      'Accepts rate:// URIs only (max 264 chars, no control characters).',
    resourcesUriInvalid:
      'Invalid URI. Use a valid rate:// URI (and replace any {slug} placeholder from templates).',
    resourcesRunButton: 'Read resource',
    resourcesRunningButton: 'Reading...',
    resourcesCopyCurlAriaLabel: 'Copy resources/read JSON-RPC 2.0 cURL command',
    resourcesCopyOutputAriaLabel: 'Copy resources/read response output',
    resourcesListError:
      'Could not load resource list from /api/mcp. Enter a URI manually or retry.',
    resourcesLoadedAnnouncement: 'Loaded resource list from server.',
    tabText: 'Text',
    completionButton: 'Suggest',
    completionLoadingButton: 'Suggesting...',
    completionSuggestionsLabel:
      'Autocomplete suggestions (completion/complete)',
    completionArgLabel: 'Argument',
    completionQueryLabel: 'Prefix query',
    completionQueryPlaceholder: 'Type prefix, e.g. iphone',
    completionEmpty: 'No matching suggestions found.',
    completionNotSupported:
      'The current server has not enabled completion/complete (-32601) yet. You can still enter values manually.',
    completionError:
      'Could not load autocomplete suggestions. You can still enter values manually.',
    completionAppliedAnnouncement: 'Applied suggestion',
    completionLoadedAnnouncement: 'Loaded autocomplete suggestions',
    completionCopyCurlAriaLabel:
      'Copy completion/complete JSON-RPC 2.0 cURL command',
    completionCurlHeading: 'cURL (completion/complete)',
    completionHasMoreHint:
      'Showing top suggestions. Type more characters to narrow down.',
    completionPlaceholderHint:
      'Select a dynamic resource template to enable autocomplete for {slug}.',
    completionContextLabel: 'Active context',
    completionContextEmpty: 'No extra context',
    completionApplyAndRunButton: 'Apply & Run Prompt',
    completionApplyAndRunAriaPrefix: 'Apply suggestion and run prompt',
    completionAppliedAndRunningAnnouncement:
      'Applied suggestion and running prompt',
  },
};

export const MCP_TOOL_PRESETS: readonly McpToolPreset[] = [
  {
    id: 'search_verified_catalog',
    name: 'search_verified_catalog',
    group: 'discovery',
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
    group: 'trust',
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
    group: 'deals',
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
    group: 'deals',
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
    group: 'deals',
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
    group: 'trust',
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
    group: 'discovery',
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
    group: 'deals',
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
  {
    id: 'get_category_leaderboard',
    name: 'get_category_leaderboard',
    group: 'discovery',
    label: {
      vi: 'Bảng xếp hạng danh mục',
      en: 'Category leaderboard',
    },
    description: {
      vi: 'Xếp hạng mục đã xuất bản trong 38 danh mục chuẩn theo điểm tổng hợp, người mua, chuyên gia hoặc từng tiêu chí (5 sao).',
      en: 'Rank published items across 38 canonical categories by combined, buyer, expert, or criterion scores (5-star scale).',
    },
    defaultArgs: {
      category: 'smartphones',
      criterion: 'combined',
      priceSegment: 'all',
      limit: 5,
      locale: 'vi',
    },
  },
  {
    id: 'compare_devices_by_use_case',
    name: 'compare_devices_by_use_case',
    group: 'discovery',
    label: {
      vi: 'So sánh theo nhu cầu',
      en: 'Compare by use case',
    },
    description: {
      vi: 'So sánh 2 đến 4 mã cùng danh mục theo thông số, giá sàn xác thực, đánh giá 5 sao và trọng số nhu cầu.',
      en: 'Compare 2 to 4 same-category slugs across specs, floor prices, 5-star ratings, and weighted persona scores.',
    },
    defaultArgs: {
      slugs: [
        'apple-iphone-16-pro-max-256gb',
        'samsung-galaxy-s25-ultra-256gb',
      ],
      persona: 'balanced',
      locale: 'vi',
    },
  },
  {
    id: 'get_22_store_offers_and_price_truth',
    name: 'get_22_store_offers_and_price_truth',
    group: 'deals',
    label: {
      vi: 'Giá 22 sàn & giá thật',
      en: '22-store offers & truth',
    },
    description: {
      vi: 'Xem danh sách nơi bán còn hàng từ 22 sàn Việt Nam, giá sàn/trung vị, cờ giảm giá ảo và tóm tắt độ tin cậy.',
      en: 'Inspect live in-stock listings across 22 Vietnamese stores, floor/median price truth, fake-sale flags, and review trust.',
    },
    defaultArgs: {
      slug: 'apple-iphone-16-pro-max-256gb',
      officialOnly: false,
      limit: 5,
      locale: 'vi',
    },
  },
  {
    id: 'calculate_effective_price',
    name: 'calculate_effective_price',
    group: 'deals',
    label: {
      vi: 'Tính giá thực trả & VN/A',
      en: 'Effective price math',
    },
    description: {
      vi: 'Ước tính tiền thực trả sau voucher, thu cũ đổi mới, trả góp và chênh lệch giữa hàng rẻ nhất với Chính hãng VN/A.',
      en: 'Estimate net payable, trade-in delta, installments, and Official VN/A spread (reference estimate).',
    },
    defaultArgs: {
      slug: 'apple-iphone-16-pro-max-256gb',
      discountMode: 'fixed',
      discountAmountVnd: 1000000,
      installmentTerm: 'cash',
      locale: 'vi',
    },
  },
  {
    id: 'get_merchant_trust_profile',
    name: 'get_merchant_trust_profile',
    group: 'trust',
    label: {
      vi: 'Hồ sơ uy tín cửa hàng',
      en: 'Merchant trust profile',
    },
    description: {
      vi: 'Kiểm tra điểm rủi ro DOSafe, dấu hiệu thao túng đánh giá AI và đánh giá 5 sao của một cửa hàng.',
      en: 'Inspect DOSafe scam risk, AI review manipulation score, and 5-star store rating for a merchant.',
    },
    defaultArgs: {
      slug: 'cellphones-official',
      locale: 'vi',
    },
  },
  {
    id: 'get_item_review_highlights',
    name: 'get_item_review_highlights',
    group: 'trust',
    label: {
      vi: 'Điểm nổi bật đánh giá',
      en: 'Review highlights',
    },
    description: {
      vi: 'Tổng hợp ưu/nhược điểm bằng AI cùng trích đoạn đánh giá 5 sao độ tin cậy cao đã ẩn thông tin cá nhân.',
      en: 'Retrieve AI-clustered pros/cons and PII-redacted high-trust 5-star review excerpts for an item.',
    },
    defaultArgs: {
      slug: 'apple-iphone-16-pro-max-256gb',
      limit: 5,
      locale: 'vi',
    },
  },
  {
    id: 'get_reviewer_profile',
    name: 'get_reviewer_profile',
    group: 'trust',
    label: {
      vi: 'Hồ sơ người đánh giá',
      en: 'Reviewer profile',
    },
    description: {
      vi: 'Xem hạng thành viên, trust XP, cấp xác minh và đánh giá 5 sao gần đây của reviewer hoặc chuyên trang lab (Zero-PII).',
      en: 'Fetch rank tier, trust XP, verification level, and recent 5-star reviews for a public reviewer or lab source.',
    },
    defaultArgs: {
      slug: 'dxomark',
    },
  },
  {
    id: 'get_chain_branches',
    name: 'get_chain_branches',
    group: 'ecosystem',
    label: {
      vi: 'Chi nhánh chuỗi thương hiệu',
      en: 'Chain branches',
    },
    description: {
      vi: 'Liệt kê các chi nhánh đã xuất bản và số lượng theo tỉnh/quận của một chuỗi thương hiệu hoặc ngân hàng.',
      en: 'List paginated published Place branches and province/district counts for a chain or bank slug.',
    },
    defaultArgs: {
      slug: 'highlands-coffee',
      province: 'ho-chi-minh',
      sort: 'rating_desc',
      limit: 10,
      offset: 0,
      locale: 'vi',
    },
  },
  {
    id: 'get_place_location_facets',
    name: 'get_place_location_facets',
    group: 'ecosystem',
    label: {
      vi: 'Thống kê địa điểm theo tỉnh',
      en: 'Place location facets',
    },
    description: {
      vi: 'Đếm số địa điểm đã xuất bản theo tỉnh/thành và quận/huyện cho 12 danh mục Place tại Việt Nam.',
      en: 'Count published Vietnam listings by province and district for the 12 canonical Place categories.',
    },
    defaultArgs: {
      category: 'cafes',
      province: 'ho-chi-minh',
    },
  },
  {
    id: 'get_item_relations',
    name: 'get_item_relations',
    group: 'ecosystem',
    label: {
      vi: 'Đồ thị liên kết thực thể',
      en: 'Item relations graph',
    },
    description: {
      vi: 'Xem quan hệ đi và đến của một mục như chuỗi, chủ đầu tư, nhà thầu, đơn vị phát hành và thống kê 5 sao.',
      en: 'Inspect outgoing and incoming entity relations (chain, developer, contractor, issuer) with 5-star aggregates.',
    },
    defaultArgs: {
      slug: 'highlands-coffee',
      locale: 'vi',
    },
  },
  {
    id: 'get_bank_type_facets',
    name: 'get_bank_type_facets',
    group: 'ecosystem',
    label: {
      vi: 'Phân loại ngân hàng VN',
      en: 'Bank type facets',
    },
    description: {
      vi: 'Tổng hợp số lượng ngân hàng tại Việt Nam theo nhóm nhà nước, cổ phần, nước ngoài và ngân hàng số.',
      en: 'Aggregate published Vietnamese bank counts by bank_type classification (no parameters required).',
    },
    defaultArgs: {},
  },
  {
    id: 'search_verified_businesses',
    name: 'search_verified_businesses',
    group: 'ecosystem',
    label: {
      vi: 'Tìm doanh nghiệp xác thực',
      en: 'Search businesses',
    },
    description: {
      vi: 'Tìm doanh nghiệp đã xác minh tên miền theo từ khóa, vai trò hoặc mã quốc gia ISO 2 ký tự (Zero-PII).',
      en: 'Search domain-verified public business entities by keyword, role, or ISO alpha-2 country code.',
    },
    defaultArgs: {
      query: 'FPT',
      country: 'VN',
      limit: 5,
    },
  },
  {
    id: 'get_business_profile',
    name: 'get_business_profile',
    group: 'ecosystem',
    label: {
      vi: 'Hồ sơ doanh nghiệp xác thực',
      en: 'Business profile',
    },
    description: {
      vi: 'Lấy hồ sơ công khai, vai trò, tên miền đã xác minh và danh sách mục đã duyệt của một doanh nghiệp theo slug.',
      en: 'Fetch a domain-verified public business profile, roles, verified domains, and approved catalog listings.',
    },
    defaultArgs: {
      slug: 'fpt-retail',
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

  const ratingSource = firstNonEmptyString(rec, ['rating_source']);
  const stars = firstFiniteNumber(rec, [
    'bayesian_rating_5',
    'rating_5',
    'average_rating_5',
    'user_rating_5',
  ]);
  const hasExpertField =
    firstFiniteNumber(rec, ['expert_rating_10', 'expert_score_10']) !== null;
  if (stars !== null && stars > 0) {
    parts.push(
      ratingSource === 'expert' && !hasExpertField
        ? `${expertLabel}: ${formatStarsText(stars, locale, 1)}`
        : formatStarsText(stars, locale, 1)
    );
  }

  // When rating_source is present, jreviews_score_10 is already represented by
  // rating_5 with explicit provenance, so avoid duplicating or mislabeling it.
  const expertRaw = firstFiniteNumber(
    rec,
    ratingSource !== null
      ? ['expert_rating_10', 'expert_score_10']
      : ['expert_rating_10', 'expert_score_10', 'jreviews_score_10']
  );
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

const MCP_PLAYGROUND_MAX_ERROR_DETAIL_CHARS = 512;

function normalizeMarkdownDashes(text: string): string {
  return sanitizeLoneSurrogates(text).replace(/[\u2013\u2014]/g, '-');
}

function isAbortErrorLike(err: unknown): boolean {
  try {
    return (
      typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name?: unknown }).name === 'AbortError'
    );
  } catch {
    return false;
  }
}

function safeFormatErrorDetail(err: unknown): string {
  let raw = '';
  try {
    if (typeof err === 'string') {
      raw = err;
    } else if (err instanceof Error) {
      raw = typeof err.message === 'string' ? err.message : '';
    } else if (typeof err === 'object' && err !== null) {
      const candidate = (err as { message?: unknown }).message;
      raw = typeof candidate === 'string' ? candidate : String(err);
    } else {
      raw = String(err);
    }
  } catch {
    return 'Unknown error';
  }
  const normalized = normalizeMarkdownDashes(raw);
  return normalized
    ? sliceUtf16Safe(normalized, MCP_PLAYGROUND_MAX_ERROR_DETAIL_CHARS)
    : 'Unknown error';
}

export function sanitizeMcpDisplayText(raw: unknown, maxLen = 400): string {
  if (typeof raw !== 'string') return '';
  return sliceUtf16Safe(
    normalizeMarkdownDashes(raw).replace(CONTROL_CHARS_RE, ' ').trim(),
    maxLen
  );
}

function extractTextFromPromptContent(content: unknown): string {
  if (typeof content === 'string') {
    return normalizeMarkdownDashes(content.trim());
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      const text = extractTextFromPromptContent(item);
      if (text) parts.push(text);
    }
    return parts.join('\n\n');
  }
  if (isPlainRecord(content)) {
    if (content.type === 'text' && typeof content.text === 'string') {
      return normalizeMarkdownDashes(content.text.trim());
    }
    if (content.type === 'resource' && isPlainRecord(content.resource)) {
      const uri =
        typeof content.resource.uri === 'string'
          ? sanitizeMcpDisplayText(content.resource.uri, 264)
          : 'resource';
      const text =
        typeof content.resource.text === 'string'
          ? normalizeMarkdownDashes(content.resource.text.trim())
          : '';
      return text ? `**${uri}**\n\n${text}` : `**${uri}**`;
    }
  }
  return '';
}

export function extractMcpMarkdown(
  parsed: unknown,
  toolName = 'mcp_response',
  locale: McpPlaygroundLocale = 'vi'
): string {
  if (!parsed || typeof parsed !== 'object') {
    return typeof parsed === 'string' ? normalizeMarkdownDashes(parsed) : '';
  }
  const record = parsed as Record<string, unknown>;

  if (record.error && typeof record.error === 'object') {
    const err = record.error as Record<string, unknown>;
    const code = err.code !== undefined ? String(err.code) : 'unknown';
    const message =
      typeof err.message === 'string'
        ? normalizeMarkdownDashes(err.message)
        : 'Unknown JSON-RPC error';
    return `### JSON-RPC Error (${code})\n\n${message}`;
  }

  const result = record.result;
  if (result && typeof result === 'object') {
    const resObj = result as Record<string, unknown>;

    // Handle prompts/get result shape: { description?, messages: [{ role, content }] }
    if (Array.isArray(resObj.messages) && resObj.messages.length > 0) {
      const sections: string[] = [
        `### ${sanitizeMcpDisplayText(toolName, 128) || 'prompt'}`,
      ];
      if (
        typeof resObj.description === 'string' &&
        resObj.description.trim().length > 0
      ) {
        sections.push(normalizeMarkdownDashes(resObj.description.trim()));
      }
      for (const message of resObj.messages.slice(0, 20)) {
        if (!isPlainRecord(message)) continue;
        const role =
          typeof message.role === 'string'
            ? sanitizeMcpDisplayText(message.role, 32) || 'message'
            : 'message';
        const text = extractTextFromPromptContent(message.content);
        if (text) {
          sections.push(`#### ${role}\n\n${text}`);
        }
      }
      if (sections.length > 1) {
        return sections.join('\n\n');
      }
    }

    // Handle resources/read result shape: { contents: [{ uri, mimeType?, text? }] }
    if (Array.isArray(resObj.contents) && resObj.contents.length > 0) {
      const blocks: string[] = [];
      for (const entry of resObj.contents.slice(0, 10)) {
        if (!isPlainRecord(entry)) continue;
        const uri =
          typeof entry.uri === 'string'
            ? sanitizeMcpDisplayText(entry.uri, MCP_RESOURCE_URI_MAX_LENGTH)
            : toolName;
        const mimeType =
          typeof entry.mimeType === 'string'
            ? sanitizeMcpDisplayText(entry.mimeType, 64)
            : 'text/plain';
        const header = `### ${uri} (\`${mimeType}\`)`;
        if (typeof entry.text === 'string' && entry.text.trim().length > 0) {
          const text = normalizeMarkdownDashes(entry.text.trim());
          if (mimeType.includes('json')) {
            const parsedJson = parseSafeJson(text);
            const body = parsedJson.ok
              ? JSON.stringify(parsedJson.value, null, 2)
              : text;
            blocks.push(`${header}\n\n\`\`\`json\n${body}\n\`\`\``);
          } else {
            blocks.push(`${header}\n\n${text}`);
          }
        } else {
          blocks.push(header);
        }
      }
      if (blocks.length > 0) {
        return blocks.join('\n\n');
      }
    }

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
              blocks.push(normalizeMarkdownDashes(summaryMd.trim()));
            } else {
              blocks.push(
                formatJsonObjectAsMarkdown(maybeJson.value, toolName, locale)
              );
            }
          } else {
            blocks.push(normalizeMarkdownDashes(text));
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
        sliceUtf16Safe(
          sanitizeLoneSurrogates(boundedText),
          MCP_PLAYGROUND_MAX_PRETTY_CHARS
        ) + '\n... (truncated)',
      markdown: `### HTTP ${safeStatus}\n\n${copy.truncatedNotice}`,
    };
  }

  const candidate = unwrapSseJsonPayload(boundedText);
  const parsed = parseSafeJson(candidate);
  if (!parsed.ok) {
    const safePreview = sliceUtf16Safe(
      sanitizeLoneSurrogates(boundedText),
      MCP_PLAYGROUND_MAX_PRETTY_CHARS
    );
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
      markdown: `### HTTP ${safeStatus}\n\n${copy.statusInvalidJson}\n\n\`\`\`\n${sliceUtf16Safe(safePreview, 1000)}\n\`\`\``,
    };
  }

  const pretty = JSON.stringify(parsed.value, null, 2);
  const cappedPretty =
    pretty.length > MCP_PLAYGROUND_MAX_PRETTY_CHARS
      ? `${sliceUtf16Safe(pretty, MCP_PLAYGROUND_MAX_PRETTY_CHARS)}\n... (truncated)`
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

function normalizeSafeRpcId(requestId: number | string = 1): number | string {
  if (typeof requestId === 'number' && Number.isFinite(requestId)) {
    return Math.trunc(requestId);
  }
  if (typeof requestId === 'string' && requestId.trim().length > 0) {
    return requestId.trim().slice(0, 64);
  }
  return 1;
}

export function buildMcpPromptsListRequest(
  requestId: number | string = 1
): McpJsonRpcGenericRequest {
  return {
    jsonrpc: '2.0',
    id: normalizeSafeRpcId(requestId),
    method: 'prompts/list',
    params: {},
  };
}

export function buildMcpPromptGetRequest(
  promptName: string,
  rawArgs: unknown,
  requestId: number | string = 1
): McpJsonRpcGenericRequest {
  const safeName =
    typeof promptName === 'string' &&
    SAFE_PROMPT_NAME_RE.test(promptName.trim())
      ? promptName.trim()
      : 'compare-products';
  const safeArgs = isPlainRecord(rawArgs)
    ? (stripUnsafeJsonKeys(rawArgs) as Record<string, unknown>)
    : (Object.create(null) as Record<string, unknown>);
  return {
    jsonrpc: '2.0',
    id: normalizeSafeRpcId(requestId),
    method: 'prompts/get',
    params: {
      name: safeName,
      arguments: safeArgs,
    },
  };
}

export function buildMcpResourcesListRequest(
  requestId: number | string = 1
): McpJsonRpcGenericRequest {
  return {
    jsonrpc: '2.0',
    id: normalizeSafeRpcId(requestId),
    method: 'resources/list',
    params: {},
  };
}

export function buildMcpResourceTemplatesListRequest(
  requestId: number | string = 1
): McpJsonRpcGenericRequest {
  return {
    jsonrpc: '2.0',
    id: normalizeSafeRpcId(requestId),
    method: 'resources/templates/list',
    params: {},
  };
}

export function validateMcpResourceUriInput(
  rawUri: unknown,
  locale: McpPlaygroundLocale
):
  | { readonly ok: true; readonly uri: string }
  | { readonly ok: false; readonly message: string } {
  const copy = MCP_PLAYGROUND_COPY[locale];
  if (typeof rawUri !== 'string') {
    return { ok: false, message: copy.resourcesUriInvalid };
  }
  const trimmed = rawUri.trim();
  if (
    !trimmed ||
    trimmed.length > MCP_RESOURCE_URI_MAX_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('{') ||
    trimmed.includes('}') ||
    (!MCP_RESOURCE_URI_SYNTAX_RE.test(trimmed) &&
      !MCP_ORIGIN_RESOURCE_URI_SYNTAX_RE.test(trimmed))
  ) {
    return { ok: false, message: copy.resourcesUriInvalid };
  }
  return { ok: true, uri: trimmed };
}

export function buildMcpResourceReadRequest(
  uri: string,
  requestId: number | string = 1
): McpJsonRpcGenericRequest {
  const trimmed = typeof uri === 'string' ? uri.trim() : '';
  const safeUri =
    trimmed.length > 0 &&
    trimmed.length <= MCP_RESOURCE_URI_MAX_LENGTH &&
    !trimmed.includes('..') &&
    (MCP_RESOURCE_URI_SYNTAX_RE.test(trimmed) ||
      MCP_ORIGIN_RESOURCE_URI_SYNTAX_RE.test(trimmed))
      ? trimmed
      : 'rate://llms.txt';
  return {
    jsonrpc: '2.0',
    id: normalizeSafeRpcId(requestId),
    method: 'resources/read',
    params: {
      uri: safeUri,
    },
  };
}

function formatGenericMcpCurlSnippet(
  payloadObject: McpJsonRpcGenericRequest | McpJsonRpcRequest,
  endpointUrl: string = MCP_PLAYGROUND_CANONICAL_URL
): string {
  const safeEndpoint = sanitizeMcpEndpointUrl(endpointUrl);
  const payload = JSON.stringify(payloadObject);
  return [
    `curl -sS -X POST '${escapeShellSingleQuoted(safeEndpoint)}' \\`,
    "  -H 'Content-Type: application/json' \\",
    "  -H 'Accept: application/json, text/event-stream' \\",
    `  --data-raw '${escapeShellSingleQuoted(payload)}'`,
  ].join('\n');
}

export function formatMcpPromptGetCurlSnippet(
  promptName: string,
  rawArgs: unknown,
  endpointUrl: string = MCP_PLAYGROUND_CANONICAL_URL
): string {
  return formatGenericMcpCurlSnippet(
    buildMcpPromptGetRequest(promptName, rawArgs, 1),
    endpointUrl
  );
}

export function formatMcpResourceReadCurlSnippet(
  uri: string,
  endpointUrl: string = MCP_PLAYGROUND_CANONICAL_URL
): string {
  return formatGenericMcpCurlSnippet(
    buildMcpResourceReadRequest(uri, 1),
    endpointUrl
  );
}

export const MCP_COMPLETION_MAX_CONTEXT_ARGS = 10;
const BIDI_OR_FORMAT_CHARS_RE = /[\p{Cf}\uFEFF]/gu;

export function sanitizeCompletionQueryValue(
  raw: unknown,
  maxUtf16Len: number = MCP_COMPLETION_MAX_QUERY_LENGTH
): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHARS_RE, '')
    .replace(BIDI_OR_FORMAT_CHARS_RE, '')
    .trim();
  return sliceUtf16Safe(cleaned, maxUtf16Len).trim();
}

/**
 * Produces a stable, key-order-independent serialized key for prompt
 * completion context arguments so UI invalidation only fires when the
 * effective context actually changes.
 */
export function serializePromptCompletionContextKey(
  contextArgs: Readonly<Record<string, string>>
): string {
  return JSON.stringify(
    Object.keys(contextArgs)
      .sort()
      .map((key) => [key, contextArgs[key] ?? ''])
  );
}

/**
 * Safely extract bounded non-target completion context arguments from the
 * active prompt JSON input, keeping prompt `locale` (defaulting to the
 * playground locale) first and dropping unsafe keys or oversized values.
 */
export function buildPromptCompletionContextArgs(
  rawArgsJson: string,
  targetArgName: string,
  fallbackLocale: McpPlaygroundLocale = 'vi'
): Record<string, string> {
  const safeFallbackLocale: McpPlaygroundLocale =
    fallbackLocale === 'en' ? 'en' : 'vi';
  const targetLower =
    typeof targetArgName === 'string' ? targetArgName.trim().toLowerCase() : '';
  const ctx: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;

  let parsedArgs: Record<string, unknown> | null = null;
  if (
    typeof rawArgsJson === 'string' &&
    rawArgsJson.length <= MCP_PLAYGROUND_MAX_ARGS_CHARS
  ) {
    const trimmed = rawArgsJson.trim();
    if (trimmed) {
      const parsed = parseSafeJson(trimmed);
      if (parsed.ok && isPlainRecord(parsed.value)) {
        parsedArgs = parsed.value;
      }
    }
  }

  let count = 0;
  if (targetLower !== 'locale') {
    let activeLocale: McpPlaygroundLocale = safeFallbackLocale;
    if (parsedArgs && Object.hasOwn(parsedArgs, 'locale')) {
      const rawLocale = parsedArgs.locale;
      if (
        typeof rawLocale === 'string' &&
        rawLocale.length <= MCP_COMPLETION_MAX_QUERY_LENGTH
      ) {
        const cleanLocale =
          sanitizeCompletionQueryValue(rawLocale).toLowerCase();
        if (cleanLocale === 'vi' || cleanLocale === 'en') {
          activeLocale = cleanLocale;
        }
      }
    }
    setOwnProperty(ctx, 'locale', activeLocale);
    count += 1;
  }

  if (!parsedArgs) {
    return ctx;
  }

  for (const key of Object.keys(parsedArgs)) {
    if (count >= MCP_COMPLETION_MAX_CONTEXT_ARGS) break;
    const keyLower = key.toLowerCase();
    if (keyLower === 'locale' || keyLower === targetLower) continue;
    if (
      MCP_PLAYGROUND_FORBIDDEN_KEYS.has(keyLower) ||
      !SAFE_COMPLETION_ARG_NAME_RE.test(key)
    ) {
      continue;
    }
    if (!Object.hasOwn(parsedArgs, key)) continue;
    const rawVal = parsedArgs[key];
    if (typeof rawVal !== 'string') continue;
    if (rawVal.length > MCP_COMPLETION_MAX_QUERY_LENGTH) continue;
    const cleanVal = sanitizeCompletionQueryValue(rawVal);
    if (!cleanVal) continue;
    setOwnProperty(ctx, key, cleanVal);
    count += 1;
  }

  return ctx;
}

function isSafeCompletionRef(ref: McpCompletionRef): McpCompletionRef | null {
  if (!ref || typeof ref !== 'object') return null;
  if (ref.type === 'ref/prompt') {
    const name = typeof ref.name === 'string' ? ref.name.trim() : '';
    if (
      !name ||
      name.length > MCP_PROMPT_NAME_MAX_LENGTH ||
      !SAFE_PROMPT_NAME_RE.test(name)
    ) {
      return null;
    }
    return { type: 'ref/prompt', name };
  }
  if (ref.type === 'ref/resource') {
    const uri = typeof ref.uri === 'string' ? ref.uri.trim() : '';
    if (
      !uri ||
      uri.length > MCP_RESOURCE_URI_MAX_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(uri) ||
      HAS_LONE_SURROGATE_RE.test(uri) ||
      uri.includes('..') ||
      (!MCP_RESOURCE_TEMPLATE_URI_RE.test(uri) &&
        !MCP_RESOURCE_URI_SYNTAX_RE.test(uri))
    ) {
      return null;
    }
    return { type: 'ref/resource', uri };
  }
  return null;
}

export function buildMcpCompleteRequest(options: {
  readonly ref: McpCompletionRef;
  readonly argumentName: string;
  readonly value: string;
  readonly contextArgs?: Readonly<Record<string, string>>;
  readonly requestId?: number | string;
}): McpJsonRpcGenericRequest | null {
  const safeRef = isSafeCompletionRef(options.ref);
  if (!safeRef) return null;
  const argName =
    typeof options.argumentName === 'string' ? options.argumentName.trim() : '';
  if (
    !argName ||
    MCP_PLAYGROUND_FORBIDDEN_KEYS.has(argName.toLowerCase()) ||
    !SAFE_COMPLETION_ARG_NAME_RE.test(argName)
  ) {
    return null;
  }
  const safeValue = sanitizeCompletionQueryValue(options.value);
  const params: Record<string, unknown> = {
    ref: safeRef,
    argument: {
      name: argName,
      value: safeValue,
    },
  };
  if (isPlainRecord(options.contextArgs)) {
    const ctx: Record<string, string> = Object.create(null) as Record<
      string,
      string
    >;
    let count = 0;
    for (const key of Object.keys(options.contextArgs)) {
      if (count >= 10) break;
      if (
        MCP_PLAYGROUND_FORBIDDEN_KEYS.has(key.toLowerCase()) ||
        !SAFE_COMPLETION_ARG_NAME_RE.test(key)
      ) {
        continue;
      }
      const rawVal = options.contextArgs[key];
      if (typeof rawVal !== 'string') continue;
      setOwnProperty(ctx, key, sanitizeCompletionQueryValue(rawVal));
      count += 1;
    }
    if (count > 0) {
      params.context = { arguments: ctx };
    }
  }
  return {
    jsonrpc: '2.0',
    id: normalizeSafeRpcId(options.requestId ?? 1),
    method: 'completion/complete',
    params,
  };
}

export function formatMcpCompleteCurlSnippet(options: {
  readonly ref: McpCompletionRef;
  readonly argumentName: string;
  readonly value: string;
  readonly contextArgs?: Readonly<Record<string, string>>;
  readonly endpointUrl?: string;
}): string {
  const payload = buildMcpCompleteRequest({
    ref: options.ref,
    argumentName: options.argumentName,
    value: options.value,
    contextArgs: options.contextArgs,
    requestId: 1,
  });
  if (!payload) return '';
  return formatGenericMcpCurlSnippet(
    payload,
    options.endpointUrl ?? MCP_PLAYGROUND_CANONICAL_URL
  );
}

export function parseMcpCompletionResponse(
  rawText: string,
  statusCode: number,
  latencyMs: number | null,
  options?: {
    readonly truncated?: boolean;
    readonly byteLength?: number;
    readonly locale?: McpPlaygroundLocale;
    readonly maxValues?: number;
  }
): McpCompletionResult {
  const locale = options?.locale ?? 'vi';
  const copy = MCP_PLAYGROUND_COPY[locale];
  const safeStatus =
    Number.isFinite(statusCode) && statusCode >= 0 ? Math.trunc(statusCode) : 0;
  const httpOk = safeStatus >= 200 && safeStatus < 300;
  const byteLength = options?.byteLength ?? utf8ByteLength(rawText);
  const truncated = Boolean(
    options?.truncated || byteLength > MCP_COMPLETION_MAX_RESPONSE_BYTES
  );
  const maxValues = Math.min(
    Math.max(1, Math.trunc(options?.maxValues ?? MCP_COMPLETION_MAX_VALUES)),
    MCP_COMPLETION_MAX_VALUES
  );

  if (truncated) {
    return {
      ok: false,
      statusCode: safeStatus,
      values: [],
      total: null,
      hasMore: false,
      methodNotFound: false,
      latencyMs,
      byteLength,
      truncated: true,
      errorKind: 'too_large',
      errorMessage: copy.statusTooLarge,
    };
  }

  const boundedText = rawText;
  if (!boundedText.trim()) {
    return {
      ok: false,
      statusCode: safeStatus,
      values: [],
      total: null,
      hasMore: false,
      methodNotFound: false,
      latencyMs,
      byteLength,
      truncated: false,
      errorKind: 'invalid_json',
      errorMessage: copy.completionError,
    };
  }

  const candidate = unwrapSseJsonPayload(boundedText);
  const parsed = parseSafeJson(candidate);
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    return {
      ok: false,
      statusCode: safeStatus,
      values: [],
      total: null,
      hasMore: false,
      methodNotFound: false,
      latencyMs,
      byteLength,
      truncated: false,
      errorKind: 'invalid_json',
      errorMessage: copy.completionError,
    };
  }

  if (isPlainRecord(parsed.value.error)) {
    const code = parsed.value.error.code;
    const rawMsg =
      typeof parsed.value.error.message === 'string'
        ? parsed.value.error.message
        : '';
    const isMethodNotFound =
      code === -32601 || METHOD_NOT_FOUND_TEXT_RE.test(rawMsg);
    if (isMethodNotFound) {
      return {
        ok: false,
        statusCode: safeStatus,
        values: [],
        total: null,
        hasMore: false,
        methodNotFound: true,
        latencyMs,
        byteLength,
        truncated: false,
        errorKind: null,
        errorMessage: copy.completionNotSupported,
      };
    }
    const cleanMsg = sanitizeMcpDisplayText(rawMsg, 240);
    return {
      ok: false,
      statusCode: safeStatus,
      values: [],
      total: null,
      hasMore: false,
      methodNotFound: false,
      latencyMs,
      byteLength,
      truncated: false,
      errorKind: null,
      errorMessage: cleanMsg || copy.completionError,
    };
  }

  if (!httpOk) {
    return {
      ok: false,
      statusCode: safeStatus,
      values: [],
      total: null,
      hasMore: false,
      methodNotFound: false,
      latencyMs,
      byteLength,
      truncated: false,
      errorKind: null,
      errorMessage: copy.completionError,
    };
  }

  const result = parsed.value.result;
  if (!isPlainRecord(result) || !isPlainRecord(result.completion)) {
    return {
      ok: false,
      statusCode: safeStatus,
      values: [],
      total: null,
      hasMore: false,
      methodNotFound: false,
      latencyMs,
      byteLength,
      truncated: false,
      errorKind: 'invalid_json',
      errorMessage: copy.completionError,
    };
  }

  const completion = result.completion;
  if (!Array.isArray(completion.values)) {
    return {
      ok: false,
      statusCode: safeStatus,
      values: [],
      total: null,
      hasMore: false,
      methodNotFound: false,
      latencyMs,
      byteLength,
      truncated: false,
      errorKind: 'invalid_json',
      errorMessage: copy.completionError,
    };
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  let uniqueOverflow = false;
  for (const entry of completion.values.slice(0, 100)) {
    if (typeof entry !== 'string') continue;
    const clean = sanitizeMcpDisplayText(
      entry,
      MCP_COMPLETION_MAX_VALUE_LENGTH
    );
    if (!clean || seen.has(clean)) continue;
    if (deduped.length >= maxValues) {
      uniqueOverflow = true;
      break;
    }
    seen.add(clean);
    deduped.push(clean);
  }

  const rawTotal = completion.total;
  const total =
    typeof rawTotal === 'number' &&
    Number.isInteger(rawTotal) &&
    rawTotal >= 0 &&
    Number.isSafeInteger(rawTotal)
      ? rawTotal
      : null;
  const hasMore =
    completion.hasMore === true ||
    uniqueOverflow ||
    (total !== null && total > deduped.length);

  return {
    ok: true,
    statusCode: safeStatus,
    values: deduped,
    total,
    hasMore,
    methodNotFound: false,
    latencyMs,
    byteLength,
    truncated: false,
    errorKind: null,
    errorMessage: null,
  };
}

export async function executeMcpCompleteCall(options: {
  readonly ref: McpCompletionRef;
  readonly argumentName: string;
  readonly value: string;
  readonly contextArgs?: Readonly<Record<string, string>>;
  readonly locale: McpPlaygroundLocale;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxValues?: number;
  readonly requestId?: number | string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): Promise<McpCompletionResult> {
  const {
    locale,
    endpoint = MCP_PLAYGROUND_ENDPOINT,
    timeoutMs = MCP_COMPLETION_TIMEOUT_MS,
    maxBytes = MCP_COMPLETION_MAX_RESPONSE_BYTES,
    maxValues = MCP_COMPLETION_MAX_VALUES,
    signal,
    fetchImpl = fetch,
    now = () => performance.now(),
  } = options;
  const copy = MCP_PLAYGROUND_COPY[locale];

  const payload = buildMcpCompleteRequest({
    ref: options.ref,
    argumentName: options.argumentName,
    value: options.value,
    contextArgs: options.contextArgs,
    requestId: options.requestId ?? 1,
  });
  if (!payload) {
    return {
      ok: false,
      statusCode: 0,
      values: [],
      total: null,
      hasMore: false,
      methodNotFound: false,
      latencyMs: null,
      byteLength: 0,
      truncated: false,
      errorKind: 'invalid_json',
      errorMessage: copy.completionError,
    };
  }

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
        values: [],
        total: null,
        hasMore: false,
        methodNotFound: false,
        latencyMs: null,
        byteLength: 0,
        truncated: false,
        errorKind: 'aborted',
        errorMessage: null,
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
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const { text, byteLength, truncated } = await readBoundedText(
      response,
      maxBytes,
      controller.signal
    );
    const latencyMs = Math.max(0, Math.round(now() - start));
    return parseMcpCompletionResponse(text, response.status, latencyMs, {
      truncated,
      byteLength,
      locale,
      maxValues,
    });
  } catch (err) {
    const isAbort = timedOut || callerAborted || isAbortErrorLike(err);
    if (timedOut) {
      return {
        ok: false,
        statusCode: 0,
        values: [],
        total: null,
        hasMore: false,
        methodNotFound: false,
        latencyMs: Math.max(0, Math.round(now() - start)),
        byteLength: 0,
        truncated: false,
        errorKind: 'timeout',
        errorMessage: copy.statusTimeout,
      };
    }
    if (isAbort) {
      return {
        ok: false,
        statusCode: 0,
        values: [],
        total: null,
        hasMore: false,
        methodNotFound: false,
        latencyMs: null,
        byteLength: 0,
        truncated: false,
        errorKind: 'aborted',
        errorMessage: null,
      };
    }
    return {
      ok: false,
      statusCode: 0,
      values: [],
      total: null,
      hasMore: false,
      methodNotFound: false,
      latencyMs: null,
      byteLength: 0,
      truncated: false,
      errorKind: 'network_error',
      errorMessage: copy.statusNetworkError,
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onCallerAbort);
    }
  }
}

type TemplateToken =
  | { readonly kind: 'lit'; readonly text: string }
  | { readonly kind: 'var'; readonly name: string };

function tokenizeUriTemplate(uriTemplate: string): readonly TemplateToken[] {
  if (typeof uriTemplate !== 'string' || !uriTemplate) return [];
  const tokens: TemplateToken[] = [];
  const re = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(uriTemplate)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({
        kind: 'lit',
        text: uriTemplate.slice(lastIndex, match.index),
      });
    }
    const name = match[1]!;
    if (MCP_PLAYGROUND_FORBIDDEN_KEYS.has(name.toLowerCase())) {
      return [];
    }
    tokens.push({ kind: 'var', name });
    lastIndex = match.index + match[0].length;
    if (tokens.length > 16) return [];
  }
  if (lastIndex < uriTemplate.length) {
    tokens.push({ kind: 'lit', text: uriTemplate.slice(lastIndex) });
  }
  return tokens;
}

export function extractTemplatePlaceholders(
  uriTemplate: string
): readonly string[] {
  const tokens = tokenizeUriTemplate(uriTemplate);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    if (tok.kind === 'var' && !seen.has(tok.name)) {
      seen.add(tok.name);
      names.push(tok.name);
    }
  }
  return names;
}

export function matchResourceTemplateUri(
  uriTemplate: string,
  currentUri: string
): {
  readonly matched: boolean;
  readonly placeholders: readonly string[];
  readonly values: Record<string, string>;
} {
  const emptyValues: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  const tokens = tokenizeUriTemplate(uriTemplate);
  const placeholders: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    if (tok.kind === 'var' && !seen.has(tok.name)) {
      seen.add(tok.name);
      placeholders.push(tok.name);
    }
  }
  if (tokens.length === 0 || placeholders.length === 0) {
    return { matched: false, placeholders: [], values: emptyValues };
  }
  const trimmed = typeof currentUri === 'string' ? currentUri.trim() : '';
  if (!trimmed) {
    return { matched: false, placeholders, values: emptyValues };
  }
  const values: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  let pos = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'lit') {
      if (!trimmed.startsWith(tok.text, pos)) {
        return { matched: false, placeholders, values: emptyValues };
      }
      pos += tok.text.length;
      continue;
    }
    const nextTok = tokens[i + 1];
    let rawSegment: string;
    if (nextTok && nextTok.kind === 'lit') {
      const nextIdx = trimmed.indexOf(nextTok.text, pos);
      if (nextIdx === -1) {
        return { matched: false, placeholders, values: emptyValues };
      }
      rawSegment = trimmed.slice(pos, nextIdx);
      pos = nextIdx;
    } else {
      rawSegment = trimmed.slice(pos);
      pos = trimmed.length;
    }
    if (rawSegment.includes('/')) {
      return { matched: false, placeholders, values: emptyValues };
    }
    const isUnfilled =
      rawSegment === `{${tok.name}}` ||
      rawSegment.includes('{') ||
      rawSegment.includes('}');
    setOwnProperty(
      values,
      tok.name,
      isUnfilled ? '' : sanitizeCompletionQueryValue(rawSegment)
    );
  }
  if (pos !== trimmed.length) {
    return { matched: false, placeholders, values: emptyValues };
  }
  return { matched: true, placeholders, values };
}

export function applyResourceTemplateCompletion(
  uriTemplate: string,
  placeholderName: string,
  rawValue: string,
  currentUri?: string
): string {
  // Preserve "/" as %2F strictly for rate://origin/{code} so slash-bearing
  // retail MPNs (e.g. MYX33VN/A -> MYX33VN%2FA) match mcp-completions.ts and
  // MCP_ORIGIN_RESOURCE_URI_SYNTAX_RE without allowing leading/trailing slashes.
  const preserveOriginSlash =
    uriTemplate === MCP_ORIGIN_RESOURCE_TEMPLATE_URI &&
    placeholderName === 'code';
  const cleaned = sanitizeLoneSurrogates(rawValue)
    .replace(CONTROL_CHARS_RE, '')
    .replace(preserveOriginSlash ? /[{}\s]+/g : /[/{}\s]+/g, '')
    .replace(/\.\.+/g, '');
  const encoded = preserveOriginSlash
    ? cleaned.replace(/^\/+|\/+$/g, '').replace(/\//g, '%2F')
    : cleaned;
  const truncated = sliceUtf16Safe(encoded, 128);
  const safeValue = preserveOriginSlash
    ? truncated.replace(/%2?$/, '').replace(/(?:%2[fF])+$/, '')
    : truncated;
  const tokens = tokenizeUriTemplate(uriTemplate);
  if (
    !safeValue ||
    tokens.length === 0 ||
    !SAFE_COMPLETION_ARG_NAME_RE.test(placeholderName) ||
    !tokens.some((tok) => tok.kind === 'var' && tok.name === placeholderName)
  ) {
    return currentUri ?? uriTemplate;
  }
  const existing = currentUri
    ? matchResourceTemplateUri(uriTemplate, currentUri)
    : null;
  const parts: string[] = [];
  for (const tok of tokens) {
    if (tok.kind === 'lit') {
      parts.push(tok.text);
    } else if (tok.name === placeholderName) {
      parts.push(safeValue);
    } else {
      const sibling = existing?.matched ? existing.values[tok.name] : '';
      parts.push(sibling ? sibling : `{${tok.name}}`);
    }
  }
  return sliceUtf16Safe(parts.join(''), MCP_RESOURCE_URI_MAX_LENGTH);
}

export type ApplyPromptArgResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly message: string };

export function applyPromptArgCompletion(
  rawArgsJson: string,
  argName: string,
  value: string,
  locale: McpPlaygroundLocale = 'vi'
): ApplyPromptArgResult {
  const copy = MCP_PLAYGROUND_COPY[locale];
  if (
    !SAFE_COMPLETION_ARG_NAME_RE.test(argName) ||
    MCP_PLAYGROUND_FORBIDDEN_KEYS.has(argName.toLowerCase())
  ) {
    return { ok: false, message: copy.invalidArgsObject };
  }
  const trimmed = typeof rawArgsJson === 'string' ? rawArgsJson.trim() : '';
  let base: Record<string, unknown>;
  if (!trimmed) {
    base = Object.create(null) as Record<string, unknown>;
  } else {
    const parsed = parseMcpArgumentsInput(rawArgsJson, locale);
    if (!parsed.ok) {
      return { ok: false, message: parsed.message };
    }
    base = stripUnsafeJsonKeys(parsed.args) as Record<string, unknown>;
  }
  setOwnProperty(
    base,
    argName,
    sanitizeMcpDisplayText(value, MCP_COMPLETION_MAX_VALUE_LENGTH)
  );
  return { ok: true, text: JSON.stringify(base, null, 2) };
}

/**
 * Filters parsed prompt arguments down to the keys declared by the selected
 * prompt schema (so completion-only context arguments such as `category` on
 * `advise-buy-or-wait` are never forwarded to `prompts/get`) and applies the
 * playground fallback `locale` when the prompt accepts `locale` and the caller
 * omitted or left it blank.
 */
export function buildExecutablePromptArgs(
  rawArgs: Record<string, unknown>,
  prompt: Pick<McpListedPrompt, 'arguments'> | null | undefined,
  fallbackLocale: McpPlaygroundLocale = 'vi'
): Record<string, unknown> {
  const safeFallbackLocale: McpPlaygroundLocale =
    fallbackLocale === 'en' ? 'en' : 'vi';
  const stripped = stripUnsafeJsonKeys(rawArgs);
  const base: Record<string, unknown> = isPlainRecord(stripped)
    ? stripped
    : (Object.create(null) as Record<string, unknown>);

  if (!prompt || !Array.isArray(prompt.arguments)) {
    return base;
  }

  const allowedKeys = new Set<string>();
  for (const spec of prompt.arguments) {
    if (
      spec &&
      typeof spec.name === 'string' &&
      !MCP_PLAYGROUND_FORBIDDEN_KEYS.has(spec.name.toLowerCase())
    ) {
      allowedKeys.add(spec.name);
    }
  }

  const out: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  for (const key of Object.keys(base)) {
    if (!allowedKeys.has(key)) continue;
    setOwnProperty(out, key, base[key]);
  }

  if (allowedKeys.has('locale')) {
    const hasLocale = Object.hasOwn(out, 'locale');
    const rawLocale = hasLocale ? out.locale : undefined;
    const isAbsentLocale =
      !hasLocale ||
      rawLocale === undefined ||
      rawLocale === null ||
      (typeof rawLocale === 'string' &&
        sanitizeCompletionQueryValue(rawLocale).length === 0);
    if (isAbsentLocale) {
      setOwnProperty(out, 'locale', safeFallbackLocale);
    }
  }

  return out;
}

export function resolveSelectedResourceTemplate(
  templates: readonly McpListedResourceTemplate[],
  currentUri: string,
  explicitTemplateUri?: string | null,
  preferredPlaceholder?: string | null
): {
  readonly template: McpListedResourceTemplate;
  readonly placeholders: readonly string[];
  readonly placeholder: string;
  readonly queryValue: string;
  readonly filledValues: Readonly<Record<string, string>>;
  readonly contextArgs: Readonly<Record<string, string>>;
} | null {
  const buildResolution = (
    template: McpListedResourceTemplate,
    placeholders: readonly string[],
    values: Record<string, string>
  ) => {
    const preferred =
      preferredPlaceholder && placeholders.includes(preferredPlaceholder)
        ? preferredPlaceholder
        : null;
    const firstUnfilled =
      placeholders.find((name) => !values[name]) ?? placeholders[0]!;
    const placeholder = preferred ?? firstUnfilled;
    const contextArgs: Record<string, string> = Object.create(null) as Record<
      string,
      string
    >;
    for (const name of placeholders) {
      if (name !== placeholder && values[name]) {
        setOwnProperty(contextArgs, name, values[name]!);
      }
    }
    return {
      template,
      placeholders,
      placeholder,
      queryValue: values[placeholder] ?? '',
      filledValues: values,
      contextArgs,
    };
  };

  const trimmed = typeof currentUri === 'string' ? currentUri.trim() : '';
  if (explicitTemplateUri) {
    const matchedTpl = templates.find(
      (t) => t.uriTemplate === explicitTemplateUri
    );
    if (matchedTpl) {
      const m = matchResourceTemplateUri(matchedTpl.uriTemplate, trimmed);
      if (m.placeholders.length > 0) {
        return buildResolution(
          matchedTpl,
          m.placeholders,
          m.matched ? m.values : (Object.create(null) as Record<string, string>)
        );
      }
    }
  }
  for (const tpl of templates) {
    if (trimmed === tpl.uriTemplate) {
      const m = matchResourceTemplateUri(tpl.uriTemplate, trimmed);
      if (m.placeholders.length > 0) {
        return buildResolution(tpl, m.placeholders, m.values);
      }
    }
  }
  for (const tpl of templates) {
    const m = matchResourceTemplateUri(tpl.uriTemplate, trimmed);
    if (m.matched && m.placeholders.length > 0) {
      return buildResolution(tpl, m.placeholders, m.values);
    }
  }
  return null;
}

export function computeResourceUriTransition(input: {
  readonly templates: readonly McpListedResourceTemplate[];
  readonly staticResourceUris: readonly string[];
  readonly prevUri: string;
  readonly nextUri: string;
  readonly prevSelectedTemplateUri: string | null;
  readonly prevArgName: string;
  readonly explicitTemplateUri?: string | null;
  readonly preserveCompletion?: boolean;
}): {
  readonly nextSelectedTemplateUri: string | null;
  readonly shouldResetCompletion: boolean;
  readonly nextArgName: string;
  readonly nextQuery: string | null;
} {
  if (input.explicitTemplateUri !== undefined) {
    return {
      nextSelectedTemplateUri: input.explicitTemplateUri,
      shouldResetCompletion: !input.preserveCompletion,
      nextArgName: input.preserveCompletion ? input.prevArgName : '',
      nextQuery: null,
    };
  }

  const trimmedNext =
    typeof input.nextUri === 'string' ? input.nextUri.trim() : '';
  const isStaticMatch = input.staticResourceUris.includes(trimmedNext);
  if (isStaticMatch) {
    return {
      nextSelectedTemplateUri: null,
      shouldResetCompletion: true,
      nextArgName: '',
      nextQuery: null,
    };
  }

  const isExactTemplate = input.templates.some(
    (t) => t.uriTemplate === trimmedNext
  );
  if (isExactTemplate) {
    return {
      nextSelectedTemplateUri: trimmedNext,
      shouldResetCompletion: true,
      nextArgName: '',
      nextQuery: null,
    };
  }

  const prevResolved = resolveSelectedResourceTemplate(
    input.templates,
    input.prevUri,
    input.prevSelectedTemplateUri,
    input.prevArgName || null
  );
  const nextResolved = resolveSelectedResourceTemplate(
    input.templates,
    trimmedNext,
    null,
    input.prevArgName || null
  );
  const nextSelectedTemplateUri = nextResolved?.template.uriTemplate ?? null;
  const sameTemplateAndPlaceholder =
    Boolean(nextSelectedTemplateUri) &&
    prevResolved?.template.uriTemplate === nextSelectedTemplateUri &&
    prevResolved?.placeholder === nextResolved?.placeholder;

  return {
    nextSelectedTemplateUri,
    shouldResetCompletion: true,
    nextArgName: sameTemplateAndPlaceholder ? input.prevArgName : '',
    nextQuery: null,
  };
}

export function parseMcpPromptsListResponse(
  rawJson: string
): readonly McpListedPrompt[] {
  const parsed = parseSafeJson(rawJson);
  if (!parsed.ok || !isPlainRecord(parsed.value)) return [];
  const result = parsed.value.result;
  if (!isPlainRecord(result) || !Array.isArray(result.prompts)) return [];
  const prompts: McpListedPrompt[] = [];
  for (const entry of result.prompts.slice(0, 50)) {
    if (!isPlainRecord(entry)) continue;
    const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (
      !rawName ||
      rawName.length > MCP_PROMPT_NAME_MAX_LENGTH ||
      !SAFE_PROMPT_NAME_RE.test(rawName)
    ) {
      continue;
    }
    const title = sanitizeMcpDisplayText(entry.title, 160) || rawName;
    const description = sanitizeMcpDisplayText(entry.description, 600);
    const args: McpPromptArgumentSpec[] = [];
    if (Array.isArray(entry.arguments)) {
      for (const arg of entry.arguments.slice(0, 20)) {
        if (!isPlainRecord(arg)) continue;
        const argName = typeof arg.name === 'string' ? arg.name.trim() : '';
        if (
          !argName ||
          argName.length > 64 ||
          MCP_PLAYGROUND_FORBIDDEN_KEYS.has(argName) ||
          !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(argName)
        ) {
          continue;
        }
        args.push({
          name: argName,
          description: sanitizeMcpDisplayText(arg.description, 400),
          required: arg.required === true,
        });
      }
    }
    prompts.push({ name: rawName, title, description, arguments: args });
  }
  return prompts;
}

export function parseMcpResourcesListResponse(
  rawJson: string
): readonly McpListedResource[] {
  const parsed = parseSafeJson(rawJson);
  if (!parsed.ok || !isPlainRecord(parsed.value)) return [];
  const result = parsed.value.result;
  if (!isPlainRecord(result) || !Array.isArray(result.resources)) return [];
  const resources: McpListedResource[] = [];
  for (const entry of result.resources.slice(0, 50)) {
    if (!isPlainRecord(entry)) continue;
    const rawUri = typeof entry.uri === 'string' ? entry.uri.trim() : '';
    if (
      !rawUri ||
      rawUri.length > MCP_RESOURCE_URI_MAX_LENGTH ||
      rawUri.includes('..') ||
      !MCP_RESOURCE_URI_SYNTAX_RE.test(rawUri)
    ) {
      continue;
    }
    const name = sanitizeMcpDisplayText(entry.name, 120) || rawUri;
    const title = sanitizeMcpDisplayText(entry.title, 160) || name;
    const description = sanitizeMcpDisplayText(entry.description, 600);
    const mimeType = sanitizeMcpDisplayText(entry.mimeType, 64) || 'text/plain';
    resources.push({ uri: rawUri, name, title, description, mimeType });
  }
  return resources;
}

export function parseMcpResourceTemplatesListResponse(
  rawJson: string
): readonly McpListedResourceTemplate[] {
  const parsed = parseSafeJson(rawJson);
  if (!parsed.ok || !isPlainRecord(parsed.value)) return [];
  const result = parsed.value.result;
  if (!isPlainRecord(result) || !Array.isArray(result.resourceTemplates)) {
    return [];
  }
  const templates: McpListedResourceTemplate[] = [];
  for (const entry of result.resourceTemplates.slice(0, 50)) {
    if (!isPlainRecord(entry)) continue;
    const rawTemplate =
      typeof entry.uriTemplate === 'string' ? entry.uriTemplate.trim() : '';
    if (
      !rawTemplate ||
      rawTemplate.length > MCP_RESOURCE_URI_MAX_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(rawTemplate) ||
      HAS_LONE_SURROGATE_RE.test(rawTemplate) ||
      rawTemplate.includes('..') ||
      !MCP_RESOURCE_TEMPLATE_URI_RE.test(rawTemplate)
    ) {
      continue;
    }
    const name = sanitizeMcpDisplayText(entry.name, 120) || rawTemplate;
    const title = sanitizeMcpDisplayText(entry.title, 160) || name;
    const description = sanitizeMcpDisplayText(entry.description, 600);
    const mimeType =
      sanitizeMcpDisplayText(entry.mimeType, 64) || 'text/markdown';
    templates.push({
      uriTemplate: rawTemplate,
      name,
      title,
      description,
      mimeType,
    });
  }
  return templates;
}

const DEFAULT_PROMPT_ARG_EXAMPLES: Readonly<Record<string, string>> = {
  query_or_slugs:
    'apple-iphone-16-pro-max-256gb, samsung-galaxy-s25-ultra-256gb',
  use_case: 'balanced',
  category: 'smartphones',
  budget_vnd: '20000000',
  merchant_query: 'cellphones-official',
  slug: 'apple-iphone-16-pro-max-256gb',
  code: 'apple-iphone-16-pro-max-256gb',
};

export function buildDefaultPromptArgs(
  prompt: McpListedPrompt,
  locale: McpPlaygroundLocale
): Record<string, string> {
  const args: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const spec of prompt.arguments) {
    if (MCP_PLAYGROUND_FORBIDDEN_KEYS.has(spec.name)) continue;
    if (spec.name === 'locale') {
      setOwnProperty(args, 'locale', locale);
      continue;
    }
    if (spec.name === 'goal') {
      setOwnProperty(
        args,
        'goal',
        locale === 'vi'
          ? 'laptop 16GB RAM duoi 25 trieu cho sinh vien'
          : 'lightweight laptop 16GB RAM under 25M VND'
      );
      continue;
    }
    const sample = Object.hasOwn(DEFAULT_PROMPT_ARG_EXAMPLES, spec.name)
      ? DEFAULT_PROMPT_ARG_EXAMPLES[spec.name]!
      : null;
    if (sample !== null) {
      setOwnProperty(args, spec.name, sample);
    } else if (spec.required) {
      setOwnProperty(args, spec.name, '');
    }
  }
  return args;
}

export async function executeBoundedMcpRpcCall(options: {
  readonly payload: McpJsonRpcRequest | McpJsonRpcGenericRequest;
  readonly label: string;
  readonly locale: McpPlaygroundLocale;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): Promise<ParsedMcpResponse> {
  const {
    payload,
    label,
    locale,
    endpoint = MCP_PLAYGROUND_ENDPOINT,
    timeoutMs = MCP_PLAYGROUND_TIMEOUT_MS,
    maxBytes = MCP_PLAYGROUND_MAX_RESPONSE_BYTES,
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
    const body = JSON.stringify(payload);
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
      toolName: label,
    });
  } catch (err) {
    const isAbort = timedOut || callerAborted || isAbortErrorLike(err);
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
    const detail = safeFormatErrorDetail(err);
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
  return executeBoundedMcpRpcCall({
    payload: buildMcpJsonRpcRequest(
      options.toolName,
      options.args,
      options.requestId ?? 1
    ),
    label: options.toolName,
    locale: options.locale,
    endpoint: options.endpoint,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
}

export async function executeMcpPromptsListCall(options: {
  readonly locale: McpPlaygroundLocale;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly requestId?: number | string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): Promise<{
  readonly response: ParsedMcpResponse;
  readonly prompts: readonly McpListedPrompt[];
}> {
  const response = await executeBoundedMcpRpcCall({
    payload: buildMcpPromptsListRequest(options.requestId ?? 1),
    label: 'prompts/list',
    locale: options.locale,
    endpoint: options.endpoint,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
  return {
    response,
    prompts: response.ok ? parseMcpPromptsListResponse(response.rawJson) : [],
  };
}

export async function executeMcpPromptGetCall(options: {
  readonly promptName: string;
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
  return executeBoundedMcpRpcCall({
    payload: buildMcpPromptGetRequest(
      options.promptName,
      options.args,
      options.requestId ?? 1
    ),
    label: options.promptName,
    locale: options.locale,
    endpoint: options.endpoint,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
}

export async function executeMcpResourcesListCall(options: {
  readonly locale: McpPlaygroundLocale;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly requestId?: number | string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): Promise<{
  readonly response: ParsedMcpResponse;
  readonly resources: readonly McpListedResource[];
}> {
  const response = await executeBoundedMcpRpcCall({
    payload: buildMcpResourcesListRequest(options.requestId ?? 1),
    label: 'resources/list',
    locale: options.locale,
    endpoint: options.endpoint,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
  return {
    response,
    resources: response.ok
      ? parseMcpResourcesListResponse(response.rawJson)
      : [],
  };
}

export async function executeMcpResourceTemplatesListCall(options: {
  readonly locale: McpPlaygroundLocale;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly requestId?: number | string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): Promise<{
  readonly response: ParsedMcpResponse;
  readonly templates: readonly McpListedResourceTemplate[];
}> {
  const response = await executeBoundedMcpRpcCall({
    payload: buildMcpResourceTemplatesListRequest(options.requestId ?? 1),
    label: 'resources/templates/list',
    locale: options.locale,
    endpoint: options.endpoint,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
  return {
    response,
    templates: response.ok
      ? parseMcpResourceTemplatesListResponse(response.rawJson)
      : [],
  };
}

export async function executeMcpResourceReadCall(options: {
  readonly uri: string;
  readonly locale: McpPlaygroundLocale;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly requestId?: number | string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): Promise<ParsedMcpResponse> {
  const validated = validateMcpResourceUriInput(options.uri, options.locale);
  if (!validated.ok) {
    return {
      ok: false,
      statusCode: 0,
      httpOk: false,
      isToolError: false,
      isToolNotFound: false,
      latencyMs: null,
      byteLength: 0,
      truncated: false,
      errorKind: 'invalid_json',
      errorMessage: validated.message,
      rawJson: JSON.stringify({ error: validated.message }, null, 2),
      markdown: `### Error\n\n${validated.message}`,
    };
  }
  return executeBoundedMcpRpcCall({
    payload: buildMcpResourceReadRequest(validated.uri, options.requestId ?? 1),
    label: validated.uri,
    locale: options.locale,
    endpoint: options.endpoint,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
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
      readonly category: CanonicalCategorySlug | null;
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

  let safeCategory: CanonicalCategorySlug | null = null;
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
        !isCanonicalCategorySlug(trimmed)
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
    readonly category?: CanonicalCategorySlug | null;
    readonly limit: number;
    readonly requestUrl: string;
    readonly freshness?: string | null;
    readonly truncated?: boolean;
    readonly byteLength?: number;
  }
): ParsedAiDigestResponse {
  const { format, locale, limit, requestUrl } = options;
  const category = options.category ?? null;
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
      category,
      limit,
      requestUrl,
      freshness,
      latencyMs,
      byteLength,
      truncated: true,
      errorKind: 'too_large',
      errorMessage: copy.digestTruncatedNotice,
      output:
        sliceUtf16Safe(
          sanitizeLoneSurrogates(boundedText),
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
      category,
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
          ? `${sliceUtf16Safe(pretty, MCP_PLAYGROUND_MAX_PRETTY_CHARS)}\n... (truncated)`
          : pretty;
      return {
        ok: httpOk,
        statusCode: safeStatus,
        httpOk,
        format,
        locale,
        category,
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
        category,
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
            body: sliceUtf16Safe(
              sanitizeLoneSurrogates(boundedText),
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
      ? `${sliceUtf16Safe(normalizedMarkdown, MCP_PLAYGROUND_MAX_PRETTY_CHARS)}\n... (truncated)`
      : normalizedMarkdown;

  return {
    ok: httpOk,
    statusCode: safeStatus,
    httpOk,
    format,
    locale,
    category,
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

export function doesAiDigestResponseMatchParams(
  response: ParsedAiDigestResponse | null,
  params: {
    readonly format: AiDigestInspectorFormat;
    readonly locale: McpPlaygroundLocale;
    readonly category?: string | null;
    readonly limit: number;
  }
): boolean {
  if (!response) return false;
  const normalizedCategory =
    typeof params.category === 'string' && params.category.trim().length > 0
      ? params.category.trim().toLowerCase()
      : null;
  return (
    response.format === params.format &&
    response.locale === params.locale &&
    (response.category ?? null) === normalizedCategory &&
    response.limit === params.limit
  );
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
      category: null,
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
        category: built.category,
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
      category: built.category,
      limit: built.limit,
      requestUrl: built.url,
      freshness,
      truncated,
      byteLength,
    });
  } catch (err) {
    const isAbort = timedOut || callerAborted || isAbortErrorLike(err);
    if (timedOut) {
      return {
        ok: false,
        statusCode: 0,
        httpOk: false,
        format: built.format,
        locale: built.locale,
        category: built.category,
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
        category: built.category,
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
    const detail = safeFormatErrorDetail(err);
    return {
      ok: false,
      statusCode: 0,
      httpOk: false,
      format: built.format,
      locale: built.locale,
      category: built.category,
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

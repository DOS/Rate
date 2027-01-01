import {
  getCompareTray,
  isCanonicalTrayCategorySlug,
  sanitizeTraySlug,
} from '@/components/compare/compare-tray';
import { parseLeaderboardSegmentParam } from '@/components/leaderboard/leaderboard-url-state';
import type { CanonicalCategorySlug } from '@/lib/canonical-category-slugs';
import {
  isNonRetailCategoryOrEntity,
  isServiceCategorySlug,
} from '@/lib/category-entity-slugs';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  sanitizeInlineText,
  sliceUtf16Safe,
} from '@/lib/client-guards';
import {
  DEFAULT_DEALS_MAX_BUDGET_VND,
  sanitizeDealsBudget,
} from '@/lib/deals-url';
import { isPlaceCategorySlug } from '@/lib/place-category-slugs';
import {
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
} from '@/lib/place-display';

export type AssistantLocale = 'vi' | 'en';

export type AssistantPageType =
  | 'pdv'
  | 'compare'
  | 'category'
  | 'leaderboard'
  | 'deals'
  | 'watchlist'
  | 'mcp'
  | 'business'
  | 'merchant'
  | 'chain'
  | 'reviewer'
  | 'inspect'
  | 'home';

export interface AssistantPageContext {
  readonly pageType: AssistantPageType;
  readonly locale: AssistantLocale;
  readonly pathname: string;
  readonly category?: string;
  readonly slug?: string;
  readonly title?: string;
  readonly traySlugs?: readonly string[];
  readonly trayCategory?: string;
  readonly filters?: Readonly<Record<string, string>>;
}

export interface AssistantPageContextInput {
  readonly pathname?: unknown;
  readonly search?: unknown;
  readonly title?: unknown;
  readonly heading?: unknown;
  readonly traySlugs?: unknown;
  readonly trayCategory?: unknown;
  readonly locale?: unknown;
  readonly category?: unknown;
}

const VALID_LOCALES: ReadonlySet<string> = new Set(['vi', 'en']);
const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,159}$/i;
const ALLOWED_FILTER_KEYS: ReadonlySet<string> = new Set([
  'cat',
  'category',
  'brand',
  'brands',
  'sort',
  'preset',
  'persona',
  'segment',
  'salemode',
  'verdict',
  'province',
  'district',
  'minprice',
  'maxprice',
  'budget',
  'price',
  'storage',
  'ram',
  'sector',
  'type',
  'role',
  'roles',
  'platform',
  'q',
  'ids',
  'slugs',
  'items',
  'empty',
]);

const MAX_PATHNAME_LEN = 240;
const MAX_TITLE_LEN = 140;
const MAX_FILTER_ENTRIES = 8;
const MAX_FILTER_VALUE_LEN = 80;
const MAX_BRANDS_FILTER_VALUE_LEN = 320;
const MAX_TRAY_SLUGS = 4;
const MAX_COMPARE_FILTER_LIST_LEN = MAX_TRAY_SLUGS * 160 + (MAX_TRAY_SLUGS - 1);
const MAX_FILTER_SEARCH_LEN = 768;

function normalizeAssistantLocale(raw: unknown): AssistantLocale {
  if (typeof raw === 'string') {
    const lower = sanitizeInlineText(raw, 12, false).toLowerCase();
    if (VALID_LOCALES.has(lower)) {
      return lower as AssistantLocale;
    }
  }
  return 'vi';
}

function sanitizeRouteSegment(raw: unknown, maxLen = 160): string | undefined {
  const cleaned = sanitizeInlineText(raw, maxLen, false);
  if (
    !cleaned ||
    UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase()) ||
    cleaned === '.' ||
    cleaned === '..' ||
    !SAFE_SEGMENT_RE.test(cleaned)
  ) {
    return undefined;
  }
  return cleaned;
}

function sanitizePathname(raw: unknown): string {
  const cleaned = sanitizeInlineText(raw, MAX_PATHNAME_LEN, false);
  if (!cleaned) return '/';
  const withoutQuery = cleaned.split(/[?#]/, 1)[0] ?? '/';
  if (!withoutQuery || /\s/.test(withoutQuery) || withoutQuery.includes('\\')) {
    return '/';
  }
  const prefixed = withoutQuery.startsWith('/')
    ? withoutQuery
    : `/${withoutQuery}`;
  const segments = prefixed
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  return segments.length > 0 ? `/${segments.join('/')}` : '/';
}

function sanitizeFilters(
  rawSearch: unknown
): Record<string, string> | undefined {
  const cleaned = sanitizeInlineText(rawSearch, MAX_FILTER_SEARCH_LEN, false);
  if (!cleaned) return undefined;
  const query = cleaned.startsWith('?') ? cleaned.slice(1) : cleaned;
  if (!query) return undefined;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(query);
  } catch {
    return undefined;
  }
  const out: Record<string, string> = {};
  let count = 0;
  for (const [rawKey, rawVal] of params.entries()) {
    if (count >= MAX_FILTER_ENTRIES) break;
    const key = sanitizeInlineText(rawKey, 32, false);
    const lowerKey = key.toLowerCase();
    if (
      !key ||
      UNSAFE_OBJECT_KEYS.has(lowerKey) ||
      !ALLOWED_FILTER_KEYS.has(lowerKey)
    ) {
      continue;
    }
    const maxLen =
      lowerKey === 'brands'
        ? MAX_BRANDS_FILTER_VALUE_LEN
        : lowerKey === 'ids' || lowerKey === 'slugs' || lowerKey === 'items'
          ? MAX_COMPARE_FILTER_LIST_LEN
          : MAX_FILTER_VALUE_LEN;
    const val = sanitizeInlineText(rawVal, maxLen, true);
    if (!val) continue;
    if (!Object.hasOwn(out, lowerKey)) {
      out[lowerKey] = val;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function sanitizeTraySlugs(raw: unknown): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  forEachOwnArrayEntry(raw, 16, (entry) => {
    const slug = sanitizeTraySlug(entry, 160);
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    out.push(slug);
    if (out.length >= MAX_TRAY_SLUGS) return false;
  });
  return out.length > 0 ? out : undefined;
}

function cleanPageTitle(heading: unknown, title: unknown): string | undefined {
  const cleanHeading = sanitizeInlineText(heading, MAX_TITLE_LEN, true);
  if (cleanHeading) return cleanHeading;
  const cleanTitle = sanitizeInlineText(title, MAX_TITLE_LEN, true);
  if (!cleanTitle) return undefined;
  const stripped = cleanTitle
    .replace(/\s*\|\s*Rate(?:\.vn)?\b.*$/i, '')
    .replace(/\s+-\s+Rate(?:\.vn)?\b.*$/i, '')
    .trim();
  return stripped || cleanTitle;
}

function readCompareCategoryFromDom(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  try {
    const link = document.querySelector?.('a[href*="/leaderboard?cat="]');
    const href = link?.getAttribute?.('href');
    if (!href) return undefined;
    const qIdx = href.indexOf('?');
    if (qIdx < 0) return undefined;
    const path = href.slice(0, qIdx).toLowerCase();
    if (!/^(?:\/(?:vi|en))?\/leaderboard$/.test(path)) return undefined;
    const query = href.slice(qIdx + 1).split('#', 1)[0] ?? '';
    const cat = new URLSearchParams(query).get('cat');
    const normalized = sanitizeInlineText(cat, 64, false).toLowerCase();
    return normalized && isCanonicalTrayCategorySlug(normalized)
      ? normalized
      : undefined;
  } catch {
    return undefined;
  }
}

function readBrowserContextInput(
  fallbackLocale?: unknown
): AssistantPageContextInput {
  if (typeof window === 'undefined') {
    return { locale: fallbackLocale };
  }
  let pathname = '/';
  let search = '';
  let title = '';
  let heading = '';
  let traySlugs: string[] = [];
  let trayCategory: string | undefined;
  let category: string | undefined;
  try {
    pathname = window.location?.pathname ?? '/';
    search = window.location?.search ?? '';
  } catch {
    pathname = '/';
    search = '';
  }
  try {
    title = document?.title ?? '';
    heading = document?.querySelector('main h1, h1')?.textContent ?? '';
    if (
      /(?:^|\/)compare(?:\/|$)/i.test(pathname) &&
      !/[?&](?:cat|category)=/i.test(search)
    ) {
      category = readCompareCategoryFromDom();
    }
  } catch {
    title = '';
    heading = '';
  }
  try {
    const tray = getCompareTray();
    const safeSlugs: string[] = [];
    const seenCategories = new Set<string>();
    for (const item of tray) {
      const safeSlug = sanitizeTraySlug(item.slug);
      if (!safeSlug) continue;
      safeSlugs.push(safeSlug);
      if (typeof item.categorySlug === 'string') {
        const normalizedCat = sanitizeInlineText(
          item.categorySlug,
          64,
          false
        ).toLowerCase();
        if (normalizedCat && isCanonicalTrayCategorySlug(normalizedCat)) {
          seenCategories.add(normalizedCat);
        }
      }
    }
    traySlugs = safeSlugs;
    if (seenCategories.size === 1) {
      trayCategory = [...seenCategories][0];
    }
  } catch {
    traySlugs = [];
    trayCategory = undefined;
  }
  return {
    pathname,
    search,
    title,
    heading,
    traySlugs,
    ...(trayCategory ? { trayCategory } : {}),
    locale: fallbackLocale,
    ...(category ? { category } : {}),
  };
}

/**
 * Extracts bounded, sanitized page context for the DOS Claw assistant.
 * Call lazily when the sidebar opens or before sending a message so closed
 * pages incur zero DOM or storage work.
 */
export function extractAssistantPageContext(
  input?: AssistantPageContextInput,
  fallbackLocale?: unknown
): AssistantPageContext {
  const source = input ?? readBrowserContextInput(fallbackLocale);
  const safePath = sanitizePathname(source.pathname);
  const rawSegments = safePath.split('/').filter(Boolean);

  let locale: AssistantLocale = normalizeAssistantLocale(
    source.locale ?? fallbackLocale
  );
  let segments = rawSegments;
  if (
    rawSegments.length > 0 &&
    VALID_LOCALES.has(rawSegments[0]!.toLowerCase())
  ) {
    locale = rawSegments[0]!.toLowerCase() as AssistantLocale;
    segments = rawSegments.slice(1);
  }

  const normalizedPath = segments.length > 0 ? `/${segments.join('/')}` : '/';
  const first = segments[0]?.toLowerCase() ?? '';
  const second = segments[1];
  const filters = sanitizeFilters(source.search);
  const traySlugs = sanitizeTraySlugs(source.traySlugs);
  const rawTrayCategory =
    typeof source.trayCategory === 'string'
      ? sanitizeInlineText(source.trayCategory, 64, false).toLowerCase()
      : undefined;
  const trayCategory =
    rawTrayCategory && isCanonicalTrayCategorySlug(rawTrayCategory)
      ? rawTrayCategory
      : undefined;
  const title = cleanPageTitle(source.heading, source.title);

  let pageType: AssistantPageType = 'home';
  let category: string | undefined;
  let slug: string | undefined;

  if (first === 'compare') {
    pageType = 'compare';
    slug = sanitizeRouteSegment(second);
    const catParam = filters?.cat ?? filters?.category;
    const rawCategory =
      catParam ??
      (typeof source.category === 'string'
        ? sanitizeInlineText(source.category, 64, false)
        : undefined);
    if (rawCategory && isCanonicalTrayCategorySlug(rawCategory.toLowerCase())) {
      category = rawCategory.toLowerCase();
    }
  } else if (first === 'leaderboard') {
    pageType = 'leaderboard';
    const secondSlug = sanitizeRouteSegment(second)?.toLowerCase();
    const catParam = filters?.cat ?? filters?.category;
    const candidate = secondSlug ?? catParam?.toLowerCase();
    if (candidate && isCanonicalTrayCategorySlug(candidate)) {
      category = candidate;
    }
  } else if (first === 'deals') {
    pageType = 'deals';
    const catParam = filters?.cat ?? filters?.category;
    if (catParam && isCanonicalTrayCategorySlug(catParam.toLowerCase())) {
      category = catParam.toLowerCase();
    }
  } else if (first === 'watchlist') {
    pageType = 'watchlist';
    const catParam = filters?.cat ?? filters?.category;
    if (catParam && isCanonicalTrayCategorySlug(catParam.toLowerCase())) {
      category = catParam.toLowerCase();
    }
  } else if (first === 'mcp' || first === 'developers') {
    pageType = 'mcp';
  } else if (first === 'businesses') {
    pageType = 'business';
    slug = sanitizeRouteSegment(second);
  } else if (first === 'merchants') {
    pageType = 'merchant';
    slug = sanitizeRouteSegment(second);
  } else if (first === 'chains') {
    pageType = 'chain';
    slug = sanitizeRouteSegment(second);
  } else if (first === 'reviewers') {
    pageType = 'reviewer';
    slug = sanitizeRouteSegment(second);
  } else if (first === 'inspect') {
    pageType = 'inspect';
  } else if (first && isCanonicalTrayCategorySlug(first)) {
    category = first;
    const itemSlug = sanitizeRouteSegment(second);
    if (itemSlug) {
      pageType = 'pdv';
      slug = itemSlug;
    } else {
      pageType = 'category';
    }
  }

  const context: AssistantPageContext = {
    pageType,
    locale,
    pathname: normalizedPath,
    ...(category ? { category } : {}),
    ...(slug ? { slug } : {}),
    ...(title ? { title } : {}),
    ...(traySlugs ? { traySlugs } : {}),
    ...(traySlugs && trayCategory ? { trayCategory } : {}),
    ...(filters ? { filters } : {}),
  };
  return context;
}

const PAGE_TYPE_LABELS: Readonly<
  Record<AssistantLocale, Readonly<Record<AssistantPageType, string>>>
> = {
  vi: {
    pdv: 'Chi tiết sản phẩm',
    compare: 'So sánh',
    category: 'Danh mục',
    leaderboard: 'Bảng xếp hạng',
    deals: 'Săn deal thật',
    watchlist: 'Danh sách theo dõi',
    mcp: 'MCP & AI Agent',
    business: 'Doanh nghiệp',
    merchant: 'Gian hàng',
    chain: 'Chuỗi cửa hàng',
    reviewer: 'Chuyên gia đánh giá',
    inspect: 'Kiểm tra link',
    home: 'Trang chủ Rate',
  },
  en: {
    pdv: 'Product details',
    compare: 'Compare',
    category: 'Category',
    leaderboard: 'Leaderboard',
    deals: 'Deal Radar',
    watchlist: 'Watchlist',
    mcp: 'MCP & AI Agent',
    business: 'Business',
    merchant: 'Merchant',
    chain: 'Chain',
    reviewer: 'Reviewer',
    inspect: 'Link inspector',
    home: 'Rate Home',
  },
};

export function getAssistantContextLabel(ctx: AssistantPageContext): string {
  if (ctx.title) {
    return ctx.title.length > 48
      ? `${ctx.title.slice(0, 45).trimEnd()}...`
      : ctx.title;
  }
  if (ctx.slug) return ctx.slug;
  if (ctx.category) return ctx.category;
  return PAGE_TYPE_LABELS[ctx.locale][ctx.pageType];
}

const QUICK_PROMPTS: Readonly<
  Record<
    AssistantLocale,
    Readonly<Record<AssistantPageType, readonly [string, string, string]>>
  >
> = {
  vi: {
    pdv: [
      'Nên mua ngay hay chờ giảm giá tiếp?',
      'Tóm tắt điểm chê thật từ người mua',
      'So sánh với đối thủ cùng tầm giá',
    ],
    compare: [
      'Trong các máy này nên chọn máy nào đáng tiền nhất?',
      'So sánh điểm người mua (5 sao) và chuyên gia',
      'Nên mua ngay hay chờ giảm giá cho máy tốt nhất?',
    ],
    category: [
      'Gợi ý top 3 lựa chọn đáng mua nhất danh mục này',
      'Sản phẩm nào đang có deal thật dưới giá trung vị?',
      'Mẫu nào được người mua chấm sao cao và ít review ảo?',
    ],
    leaderboard: [
      'Giải thích top đầu bảng xếp hạng này khác gì nhau',
      'Mẫu nào cân bằng tốt nhất giữa giá và điểm sao?',
      'Nên xem điểm người mua hay điểm chuyên gia trước?',
    ],
    deals: [
      'Deal nào hôm nay nên mua ngay, deal nào nên chờ?',
      'Kiểm tra xem có bẫy kê giá rồi giảm không',
      'Gợi ý ghép giỏ combo đa gian hàng tiết kiệm ship',
    ],
    watchlist: [
      'Làm sao quyết định nên mua ngay hay chờ giảm giá?',
      'Nên đặt mức giá mục tiêu thế nào để săn deal thật?',
      'Tối ưu giỏ combo đa gian hàng từ danh sách theo dõi',
    ],
    mcp: [
      'Hướng dẫn kết nối Rate MCP server với trợ lý AI',
      'Các công cụ MCP nào hỗ trợ Buy-or-Wait và kiểm tra giá?',
      'Ví dụ truy vấn MCP so sánh điểm 5 sao và deal thật',
    ],
    business: [
      'Đánh giá độ uy tín và rủi ro của doanh nghiệp này',
      'Người mua khen và chê nhiều nhất điểm gì?',
      'So sánh với các đơn vị cùng phân khúc',
    ],
    merchant: [
      'Shop này có uy tín không, tỉ lệ review thật bao nhiêu?',
      'Có dấu hiệu kê giá hay review seeding không?',
      'Nên mua ở shop này hay sàn chính hãng khác?',
    ],
    chain: [
      'Chất lượng dịch vụ chuỗi này giữa các chi nhánh ra sao?',
      'Chi nhánh nào được người dùng đánh giá cao nhất?',
      'So sánh giá và độ ổn định với chuỗi đối thủ',
    ],
    reviewer: [
      'Phong cách và tiêu chí chấm điểm của chuyên gia này là gì?',
      'Những sản phẩm nổi bật nhất từng được đánh giá gần đây',
      'Điểm chuyên gia này có sát với phản hồi người mua không?',
    ],
    inspect: [
      'Cách nhận biết giảm giá ảo trên Shopee, Lazada, Tiki',
      'Kiểm tra nhanh độ tin cậy một link sản phẩm như thế nào?',
      'Dấu hiệu nhận biết gian hàng có review cày xu',
    ],
    home: [
      'Điện thoại dưới 15 triệu nào đáng mua nhất hiện tại?',
      'Tìm deal thật giảm sâu hôm nay trên Rate',
      'So sánh nhanh iPhone 16 Pro Max và Galaxy S25 Ultra',
    ],
  },
  en: {
    pdv: [
      'Should I buy now or wait for a better price?',
      'Summarize real buyer complaints and pros',
      'Compare with the closest rivals at this price',
    ],
    compare: [
      'Which option here gives the best value for money?',
      'Compare buyer 5-star ratings first, then expert ratings',
      'Buy now or wait for a price drop on the top pick?',
    ],
    category: [
      'Recommend the top 3 picks in this category',
      'Which models have real deals below median price?',
      'Which items have high authentic buyer ratings?',
    ],
    leaderboard: [
      'Explain the key differences among the top ranked picks',
      'Which model balances price and 5-star ratings best?',
      'How do buyer ratings compare with expert ratings here?',
    ],
    deals: [
      'Which deals today are buy-now vs wait for a drop?',
      'Spot any inflated list-price traps to avoid',
      'Plan a multi-store combo cart to save on shipping',
    ],
    watchlist: [
      'How to decide buy-now vs wait for a price drop?',
      'How should I set realistic target prices for real deals?',
      'Optimize a multi-store combo cart from my watchlist',
    ],
    mcp: [
      'How do I connect the Rate MCP server to my AI agent?',
      'Which MCP tools return Buy-or-Wait and price history?',
      'Show an example MCP query for 5-star ratings and deals',
    ],
    business: [
      'Assess the trustworthiness and risk profile here',
      'What do verified customers praise and criticize most?',
      'Compare with similar businesses in this segment',
    ],
    merchant: [
      'Is this store trustworthy and how authentic are its reviews?',
      'Are there signs of fake markups or review seeding?',
      'Should I buy here or from another verified store?',
    ],
    chain: [
      'How consistent is service quality across branches?',
      'Which locations earn the highest buyer ratings?',
      'Compare pricing and quality against rival chains',
    ],
    reviewer: [
      'What criteria does this reviewer focus on most?',
      'Show top-rated items reviewed recently',
      'How closely do these scores align with buyer reviews?',
    ],
    inspect: [
      'How to spot fake discounts on major marketplaces',
      'What signals show a trustworthy product listing?',
      'How does Rate filter out paid seeding reviews?',
    ],
    home: [
      'Best smartphones under 15M VND right now?',
      'Show top genuine deals on Rate today',
      'Compare iPhone 16 Pro Max vs Galaxy S25 Ultra',
    ],
  },
};

const MAX_PROMPT_ENTITY_LEN = 48;
const MAX_PROMPT_FILTER_LEN = 28;
const MAX_FILTER_VND_AMOUNT = 1_000_000_000_000;
const MIN_FILTER_VND_AMOUNT = 1_000;
const MAX_VERSUS_SLUG_LEN = 200;
const MAX_VERSUS_LABEL_LEN = 36;
const MAX_QUICK_PROMPT_LEN = 140;
const PROMPT_DASH_RE = /[\u2013\u2014]+/g;
const PROMPT_OUT_OF_10_RE = /\/\s?10(?![\d])/g;
const SAFE_VERSUS_SIDE_RE = /^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/i;
const VERSUS_SPLIT_RE = /-vs-/i;
const FILTER_SLUG_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const FILTER_URL_OR_DOMAIN_RE =
  /(?:^[a-z][a-z0-9+.-]*:\/\/|^www\.|\b(?:[a-z0-9-]+\.)+(?:vn|com|net|org|io|co|shop|store|edu|gov|app|dev|me|xyz|info)\b)/i;
const FILTER_VND_COMPACT_RE =
  /^(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d{1,2})?)\s*(m|tr|trieu|triệu|k|nghin|nghìn)?$/i;

const PROMPT_VERDICT_LABELS: Readonly<
  Record<AssistantLocale, Readonly<Record<string, string>>>
> = {
  vi: {
    buy_now: 'nên mua ngay',
    good_price: 'giá tốt',
    wait_for_drop: 'chờ giảm giá',
    avoid_inflated: 'tránh kê giá',
    real_deal: 'deal thật',
  },
  en: {
    buy_now: 'buy-now',
    good_price: 'good-price',
    wait_for_drop: 'wait-for-drop',
    avoid_inflated: 'avoid-inflated',
    real_deal: 'real-deal',
  },
};

const PROMPT_SORT_LABELS: Readonly<
  Record<AssistantLocale, Readonly<Record<string, string>>>
> = {
  vi: {
    best_value: 'đáng tiền nhất',
    price_asc: 'giá thấp nhất',
    price_desc: 'giá cao nhất',
    rating_desc: 'điểm 5 sao cao nhất',
    spread_desc: 'chênh giá lớn nhất',
    most_reviewed: 'nhiều đánh giá nhất',
    merchants_desc: 'nhiều gian hàng nhất',
    newest: 'mới nhất',
  },
  en: {
    best_value: 'best value',
    price_asc: 'lowest price',
    price_desc: 'highest price',
    rating_desc: 'highest 5-star rating',
    spread_desc: 'biggest price spread',
    most_reviewed: 'most reviewed',
    merchants_desc: 'most stores',
    newest: 'newest',
  },
};

const NON_RETAIL_SAFE_SORT_KEYS: ReadonlySet<string> = new Set([
  'rating_desc',
  'most_reviewed',
  'newest',
]);

const PROMPT_PRESET_LABELS: Readonly<
  Record<AssistantLocale, Readonly<Record<string, string>>>
> = {
  vi: {
    value: 'giá trị nhất',
    camera: 'camera',
    gaming: 'gaming',
    battery: 'pin bền',
    endurance: 'pin bền lâu',
    photography: 'chụp ảnh',
    commute_anc: 'di chuyển và chống ồn',
    calls_work: 'gọi và công việc',
    audiophile: 'chất âm',
    fitness: 'tập luyện',
    office: 'văn phòng',
    smart_daily: 'dùng hằng ngày',
    study_work: 'học tập và làm việc',
    laptop_32gb: 'laptop RAM 32GB',
    flagship_phone: 'điện thoại flagship',
    quiet_air_purifier: 'máy lọc không khí êm',
  },
  en: {
    value: 'best value',
    camera: 'camera',
    gaming: 'gaming',
    battery: 'battery life',
    endurance: 'endurance & battery',
    photography: 'photography',
    commute_anc: 'commute & ANC',
    calls_work: 'calls & work',
    audiophile: 'audiophile sound',
    fitness: 'fitness',
    office: 'office work',
    smart_daily: 'daily wear',
    study_work: 'study and work',
    laptop_32gb: '32GB RAM laptop',
    flagship_phone: 'flagship phone',
    quiet_air_purifier: 'quiet air purifier',
  },
};

const PROMPT_PRESET_ALIASES: Readonly<Record<string, string>> = {
  value_hunter: 'value',
  best_value: 'value',
  anc: 'commute_anc',
  commute: 'commute_anc',
  calls: 'calls_work',
  meetings: 'calls_work',
  music: 'audiophile',
  sound: 'audiophile',
  study: 'study_work',
  productivity: 'study_work',
  health: 'fitness',
  photo: 'camera',
  vlog: 'camera',
};

const PROMPT_SEGMENT_LABELS: Readonly<
  Record<AssistantLocale, Readonly<Record<string, string>>>
> = {
  vi: {
    under15m: 'dưới 15 triệu',
    '15to25m': 'từ 15 đến 25 triệu',
    over25m: 'trên 25 triệu',
  },
  en: {
    under15m: 'under 15M VND',
    '15to25m': 'from 15M to 25M VND',
    over25m: 'over 25M VND',
  },
};

const PROMPT_SALE_MODE_LABELS: Readonly<
  Record<AssistantLocale, Readonly<Record<string, string>>>
> = {
  vi: {
    genuine_sale_drops: 'giảm giá thật',
    inflated_presale_warnings: 'cảnh báo kê giá ảo',
  },
  en: {
    genuine_sale_drops: 'genuine drops',
    inflated_presale_warnings: 'inflated markup alert',
  },
};

const NON_RETAIL_SAFE_PRESET_KEYS: ReadonlySet<string> = new Set();

const VERSUS_LABEL_WORD_MAP: Readonly<Record<string, string>> = {
  iphone: 'iPhone',
  ipad: 'iPad',
  ipod: 'iPod',
  macbook: 'MacBook',
  imac: 'iMac',
  airpods: 'AirPods',
  airtag: 'AirTag',
  oneplus: 'OnePlus',
  playstation: 'PlayStation',
  tv: 'TV',
  tvs: 'TVs',
  oled: 'OLED',
  qled: 'QLED',
  miniled: 'MiniLED',
  lcd: 'LCD',
  led: 'LED',
  uhd: 'UHD',
  hd: 'HD',
  fhd: 'FHD',
  qhd: 'QHD',
  wifi: 'WiFi',
  usb: 'USB',
  ssd: 'SSD',
  hdd: 'HDD',
  ram: 'RAM',
  cpu: 'CPU',
  gpu: 'GPU',
  anc: 'ANC',
  tws: 'TWS',
  nfc: 'NFC',
  gps: 'GPS',
  lte: 'LTE',
  ai: 'AI',
  pc: 'PC',
  se: 'SE',
  fe: 'FE',
  xl: 'XL',
  xs: 'XS',
  xr: 'XR',
  gt: 'GT',
  hp: 'HP',
  lg: 'LG',
  msi: 'MSI',
  jbl: 'JBL',
  tcl: 'TCL',
};

function formatVersusSideLabelFull(side: string): string | null {
  const tokens = side.split(/[-_.]+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const formatted = tokens.map((token) => {
    const lower = token.toLowerCase();
    if (Object.hasOwn(VERSUS_LABEL_WORD_MAP, lower)) {
      return VERSUS_LABEL_WORD_MAP[lower]!;
    }
    if (/^\d+(?:gb|tb|mb|mah|hz|khz|w|kw|mm|cm|inch|g)$/i.test(token)) {
      return token.toUpperCase();
    }
    if (/^[a-z]\d+[a-z0-9]*$/i.test(token)) {
      return token.toUpperCase();
    }
    return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
  });
  const cleaned = sanitizeInlineText(
    formatted
      .join(' ')
      .replace(PROMPT_DASH_RE, '-')
      .replace(PROMPT_OUT_OF_10_RE, ''),
    MAX_VERSUS_SLUG_LEN,
    true
  );
  return cleaned || null;
}

function truncateVersusLabel(cleaned: string): string {
  if (cleaned.length <= MAX_VERSUS_LABEL_LEN) return cleaned;
  return `${sliceUtf16Safe(cleaned, MAX_VERSUS_LABEL_LEN - 3).trimEnd()}...`;
}

function trimHeadToWordBoundary(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text.trimEnd();
  const sliced = sliceUtf16Safe(text, maxLen).trimEnd();
  const nextChar = text.charAt(maxLen);
  if (nextChar && nextChar !== ' ') {
    const lastSpace = sliced.lastIndexOf(' ');
    if (lastSpace >= 12) {
      return sliced.slice(0, lastSpace).trimEnd();
    }
  }
  return sliced;
}

function disambiguateCollidingVersusLabels(
  fullA: string,
  fullB: string
): readonly [string, string] | null {
  if (fullA.toLowerCase() === fullB.toLowerCase()) return null;
  const tokensA = fullA.split(/\s+/).filter(Boolean);
  const tokensB = fullB.split(/\s+/).filter(Boolean);
  if (tokensA.length === 0 || tokensB.length === 0) return null;

  let prefixLen = 0;
  const minLen = Math.min(tokensA.length, tokensB.length);
  while (
    prefixLen < minLen &&
    tokensA[prefixLen]!.toLowerCase() === tokensB[prefixLen]!.toLowerCase()
  ) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    tokensA[tokensA.length - 1 - suffixLen]!.toLowerCase() ===
      tokensB[tokensB.length - 1 - suffixLen]!.toLowerCase()
  ) {
    suffixLen += 1;
  }

  const diffA = tokensA.slice(prefixLen, tokensA.length - suffixLen).join(' ');
  const diffB = tokensB.slice(prefixLen, tokensB.length - suffixLen).join(' ');
  if (!diffA || !diffB || diffA.toLowerCase() === diffB.toLowerCase()) {
    return null;
  }

  const maxDiffLen = MAX_VERSUS_LABEL_LEN - 10;
  if (diffA.length > maxDiffLen || diffB.length > maxDiffLen) {
    return null;
  }

  const prefixText = tokensA.slice(0, prefixLen).join(' ');
  const formatWithDiff = (diff: string): string | null => {
    const headBudget = MAX_VERSUS_LABEL_LEN - 4 - diff.length;
    const head = trimHeadToWordBoundary(prefixText, headBudget);
    const candidate = head ? `${head}... ${diff}` : diff;
    return candidate.length <= MAX_VERSUS_LABEL_LEN ? candidate : null;
  };

  const outA = formatWithDiff(diffA);
  const outB = formatWithDiff(diffB);
  if (!outA || !outB || outA.toLowerCase() === outB.toLowerCase()) {
    return null;
  }
  return [outA, outB];
}

function isSafeVersusSideSlug(side: string): boolean {
  return (
    side.length > 0 &&
    !HAS_CONTROL_CHAR_RE.test(side) &&
    !HAS_LONE_SURROGATE_RE.test(side) &&
    !/\s/.test(side) &&
    !side.includes('..') &&
    SAFE_VERSUS_SIDE_RE.test(side) &&
    !UNSAFE_OBJECT_KEYS.has(side.toLowerCase()) &&
    !isUrlOrDomainTerm(side)
  );
}

const SAFE_VARIANT_PIN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const COUNTABLE_COMPARE_SLUG_RE = /^[a-z0-9@._-]+$/i;

function normalizeCompareTokenForLabel(raw: string): string | null {
  const cleaned = sanitizeInlineText(raw, 160, false);
  if (!cleaned) return null;
  const atIndex = cleaned.indexOf('@');
  if (atIndex === -1) {
    return isSafeVersusSideSlug(cleaned) ? cleaned : null;
  }
  if (cleaned.indexOf('@', atIndex + 1) !== -1) return null;
  const baseSlug = cleaned.slice(0, atIndex);
  const variantPin = cleaned.slice(atIndex + 1);
  if (
    !isSafeVersusSideSlug(baseSlug) ||
    !SAFE_VARIANT_PIN_RE.test(variantPin) ||
    variantPin.includes('..') ||
    UNSAFE_OBJECT_KEYS.has(variantPin.toLowerCase()) ||
    isUrlOrDomainTerm(variantPin)
  ) {
    return null;
  }
  const combined = `${baseSlug}-${variantPin}`;
  return combined.length <= MAX_VERSUS_SLUG_LEN ? combined : null;
}

function formatValidatedSlugPairLabels(
  sideA: string,
  sideB: string
): readonly [string, string] | null {
  if (sideA.toLowerCase() === sideB.toLowerCase()) {
    return null;
  }
  const fullA = formatVersusSideLabelFull(sideA);
  const fullB = formatVersusSideLabelFull(sideB);
  if (!fullA || !fullB) return null;
  const labelA = truncateVersusLabel(fullA);
  const labelB = truncateVersusLabel(fullB);
  if (labelA.toLowerCase() === labelB.toLowerCase()) {
    return disambiguateCollidingVersusLabels(fullA, fullB);
  }
  return [labelA, labelB];
}

function formatComparePairLabels(
  rawA: string,
  rawB: string
): readonly [string, string] | null {
  const normA = normalizeCompareTokenForLabel(rawA);
  const normB = normalizeCompareTokenForLabel(rawB);
  if (!normA || !normB) return null;
  return formatValidatedSlugPairLabels(normA, normB);
}

function formatSingleWatchlistLabel(raw: string): string | null {
  const norm = normalizeCompareTokenForLabel(raw);
  if (!norm) return null;
  const full = formatVersusSideLabelFull(norm);
  if (!full) return null;
  return truncateVersusLabel(full);
}

type WatchlistPromptTarget =
  | { readonly kind: 'single'; readonly label: string }
  | { readonly kind: 'pair'; readonly pair: readonly [string, string] }
  | { readonly kind: 'count'; readonly count: number };

function resolveWatchlistPromptTarget(
  items: readonly string[]
): WatchlistPromptTarget | null {
  if (items.length === 0) return null;
  if (items.length === 1) {
    const label = formatSingleWatchlistLabel(items[0]!);
    return label ? { kind: 'single', label } : { kind: 'count', count: 1 };
  }
  if (items.length === 2) {
    const pair = formatComparePairLabels(items[0]!, items[1]!);
    return pair ? { kind: 'pair', pair } : { kind: 'count', count: 2 };
  }
  return { kind: 'count', count: items.length };
}

// Kept in sync with COMBO_CART_MAX_ITEMS in src/lib/combo-cart-optimizer.ts
// without importing combo-cart-optimizer into the AssistantSidebar client graph.
export const MAX_WATCHLIST_FILTER_ITEMS = 5;

function extractDistinctSafeWatchlistItems(
  ctx: AssistantPageContext
): string[] {
  const rawList = readSafeFilter(ctx.filters, 'items');
  if (!rawList) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of rawList.split(',')) {
    const cleaned = sanitizeInlineText(part, 160, false);
    if (!cleaned || !isCountableCompareSlug(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_WATCHLIST_FILTER_ITEMS) break;
  }
  return out;
}

const PROMPT_BUSINESS_ROLE_LABELS: Readonly<
  Record<AssistantLocale, Readonly<Record<string, string>>>
> = {
  vi: {
    manufacturer_brand: 'nhà sản xuất',
    seller_distributor: 'nhà bán lẻ',
    service_provider: 'nhà cung cấp dịch vụ',
    place_operator: 'đơn vị vận hành địa điểm',
    developer_contractor: 'chủ đầu tư & nhà thầu',
  },
  en: {
    manufacturer_brand: 'manufacturers',
    seller_distributor: 'retailers',
    service_provider: 'service providers',
    place_operator: 'place operators',
    developer_contractor: 'developers & contractors',
  },
};

const PROMPT_BUSINESS_ROLE_ALIASES: Readonly<Record<string, string>> = {
  manufacturer_brand: 'manufacturer_brand',
  manufacturer: 'manufacturer_brand',
  brand: 'manufacturer_brand',
  seller_distributor: 'seller_distributor',
  seller: 'seller_distributor',
  distributor: 'seller_distributor',
  service_provider: 'service_provider',
  place_operator: 'place_operator',
  developer_contractor: 'developer_contractor',
};

const PROMPT_MERCHANT_PLATFORM_LABELS: Readonly<Record<string, string>> = {
  shopee: 'Shopee',
  lazada: 'Lazada',
  tiki: 'Tiki',
  tiktok: 'TikTok Shop',
  tiktok_shop: 'TikTok Shop',
  'tiktok-shop': 'TikTok Shop',
  sendo: 'Sendo',
  dienmayxanh: 'Dien May Xanh',
  thegioididong: 'The Gioi Di Dong',
  cellphones: 'CellphoneS',
  fptshop: 'FPT Shop',
};

const UNSAFE_FILTER_SENTINELS: ReadonlySet<string> = new Set([
  'all',
  'any',
  'none',
  'default',
  'tat ca',
  'null',
  'undefined',
  'nan',
  'infinity',
  '-infinity',
  'true',
  'false',
]);

function isUnsafeFilterSentinel(raw: string): boolean {
  const lower = raw.toLowerCase();
  if (
    UNSAFE_FILTER_SENTINELS.has(lower) ||
    UNSAFE_OBJECT_KEYS.has(lower) ||
    /^0+$/.test(lower)
  ) {
    return true;
  }
  const normalized = lower
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[-_\s]+/g, ' ')
    .trim();
  return UNSAFE_FILTER_SENTINELS.has(normalized);
}

function formatDirectoryFilterLabel(
  raw: string | undefined
): string | undefined {
  if (!raw || isUnsafeFilterSentinel(raw)) return undefined;
  return formatFilterEntityLabel(raw);
}

function formatMerchantPlatformFilter(
  filters: Readonly<Record<string, string>> | undefined
): string | undefined {
  const raw = readSafeFilter(filters, 'platform');
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (isUnsafeFilterSentinel(raw) || isUrlOrDomainTerm(raw)) {
    return undefined;
  }
  if (Object.hasOwn(PROMPT_MERCHANT_PLATFORM_LABELS, lower)) {
    return PROMPT_MERCHANT_PLATFORM_LABELS[lower]!;
  }
  return formatFilterEntityLabel(raw);
}

function formatBusinessRoleFilter(
  filters: Readonly<Record<string, string>> | undefined,
  locale: AssistantLocale
): string | undefined {
  const raw =
    readSafeFilter(filters, 'role') ?? readSafeFilter(filters, 'roles');
  if (!raw) return undefined;
  const seen = new Set<string>();
  let firstLabel: string | undefined;
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token || token === 'all') continue;
    if (!Object.hasOwn(PROMPT_BUSINESS_ROLE_ALIASES, token)) continue;
    const canonical = PROMPT_BUSINESS_ROLE_ALIASES[token]!;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    if (!firstLabel) {
      firstLabel = PROMPT_BUSINESS_ROLE_LABELS[locale][canonical];
    }
  }
  if (!firstLabel) return undefined;
  return seen.size > 1 ? `${firstLabel} +${seen.size - 1}` : firstLabel;
}

function buildDirectoryTarget(
  locale: AssistantLocale,
  kind: 'merchant' | 'business',
  catLabel: string | undefined,
  pf: ResolvedPromptFilters,
  sector: string | undefined,
  type: string | undefined,
  roleLabel: string | undefined,
  platformLabel: string | undefined
): string | null {
  if (
    !catLabel &&
    !pf.brand &&
    !pf.location &&
    !pf.q &&
    !sector &&
    !type &&
    !roleLabel &&
    !platformLabel
  ) {
    return null;
  }
  let subject: string;
  if (kind === 'merchant') {
    if (catLabel) {
      const catSubject = formatFilterSubject(locale, catLabel, pf.brand, '');
      subject =
        locale === 'en'
          ? `stores for ${catSubject}`
          : `gian hàng ${catSubject}`;
    } else {
      subject = formatFilterSubject(
        locale,
        undefined,
        pf.brand,
        locale === 'en' ? 'stores' : 'gian hàng'
      );
    }
  } else {
    if (catLabel) {
      const catSubject = formatFilterSubject(locale, catLabel, pf.brand, '');
      subject =
        locale === 'en'
          ? `businesses in ${catSubject}`
          : `doanh nghiệp ${catSubject}`;
    } else {
      subject = formatFilterSubject(
        locale,
        undefined,
        pf.brand,
        locale === 'en' ? 'businesses' : 'doanh nghiệp'
      );
    }
  }
  const maxTargetLen = 76;
  const parts: string[] = [];
  let acc = subject;
  const appendPart = (part: string): void => {
    if (parts.length >= 2) return;
    const sep = parts.length === 0 ? ' ' : ', ';
    const candidate = `${acc}${sep}${part}`;
    if (parts.length === 0 || candidate.length <= maxTargetLen) {
      parts.push(part);
      acc = candidate;
    }
  };
  if (kind === 'merchant' && platformLabel) {
    appendPart(
      locale === 'en' ? `on ${platformLabel}` : `trên ${platformLabel}`
    );
  }
  if (pf.location) {
    appendPart(locale === 'en' ? `in ${pf.location}` : `tại ${pf.location}`);
  }
  if (sector) {
    appendPart(locale === 'en' ? `in ${sector}` : `lĩnh vực ${sector}`);
  }
  if (pf.q) {
    appendPart(locale === 'en' ? `matching "${pf.q}"` : `khớp "${pf.q}"`);
  }
  const parenLabel =
    kind === 'business' && roleLabel
      ? roleLabel
      : type && type.toLowerCase() !== sector?.toLowerCase()
        ? type
        : undefined;
  if (parenLabel) {
    const withParen = `${acc} (${parenLabel})`;
    if (parts.length === 0 || withParen.length <= maxTargetLen) {
      acc = withParen;
    }
  }
  return acc;
}

/**
 * Parses a bounded `-vs-` compare slug (e.g. `iphone-16-vs-galaxy-s25`) into
 * a pair of safe, human-readable labels for quick prompts. Preserves
 * distinguishing suffixes when 36-char truncation would collide, and returns
 * `null` for malformed, ambiguous (multiple `-vs-`), self-compared, still-
 * colliding, or unsafe slugs.
 */
export function parseVersusSlugLabels(
  rawSlug: unknown
): readonly [string, string] | null {
  if (typeof rawSlug !== 'string') return null;
  if (
    rawSlug.length === 0 ||
    rawSlug.length > MAX_VERSUS_SLUG_LEN ||
    HAS_CONTROL_CHAR_RE.test(rawSlug) ||
    HAS_LONE_SURROGATE_RE.test(rawSlug) ||
    /\s/.test(rawSlug)
  ) {
    return null;
  }
  const parts = rawSlug.split(VERSUS_SPLIT_RE);
  if (parts.length !== 2) return null;
  const sideA = parts[0]!;
  const sideB = parts[1]!;
  if (!isSafeVersusSideSlug(sideA) || !isSafeVersusSideSlug(sideB)) {
    return null;
  }
  return formatValidatedSlugPairLabels(sideA, sideB);
}

const PROMPT_CATEGORY_LABELS: Readonly<
  Record<AssistantLocale, Readonly<Record<CanonicalCategorySlug, string>>>
> = {
  vi: {
    smartphones: 'điện thoại',
    tablets: 'máy tính bảng',
    laptops: 'laptop',
    smartwatches: 'đồng hồ thông minh',
    earbuds: 'tai nghe',
    tvs: 'TV',
    monitors: 'màn hình',
    cameras: 'máy ảnh',
    'air-conditioners': 'máy lạnh',
    refrigerators: 'tủ lạnh',
    'washing-machines': 'máy giặt',
    'air-purifiers': 'máy lọc không khí',
    'bank-savings': 'gói tiết kiệm ngân hàng',
    'internet-telecom': 'gói internet và viễn thông',
    supplements: 'thực phẩm chức năng',
    cosmetics: 'mỹ phẩm',
    'mother-baby': 'sản phẩm mẹ và bé',
    restaurants: 'nhà hàng',
    cafes: 'quán cà phê',
    hotels: 'khách sạn',
    homestays: 'homestay',
    'dental-clinics': 'nha khoa',
    'gyms-fitness': 'phòng gym',
    'spas-aesthetics': 'spa và thẩm mỹ',
    'english-centers': 'trung tâm tiếng Anh',
    'credit-cards': 'thẻ tín dụng',
    'vps-hosting': 'VPS và hosting',
    'real-estate-projects': 'dự án bất động sản',
    'real-estate-developers': 'chủ đầu tư bất động sản',
    'real-estate-contractors': 'nhà thầu xây dựng',
    'property-management': 'đơn vị quản lý vận hành',
    chains: 'chuỗi thương hiệu',
    banks: 'ngân hàng',
    'bank-branches': 'chi nhánh ngân hàng',
    'hosting-providers': 'nhà cung cấp hosting và cloud',
    'telecom-providers': 'nhà mạng và viễn thông',
    'hospitals-clinics': 'bệnh viện và phòng khám',
    schools: 'trường học',
  },
  en: {
    smartphones: 'smartphones',
    tablets: 'tablets',
    laptops: 'laptops',
    smartwatches: 'smartwatches',
    earbuds: 'earbuds',
    tvs: 'TVs',
    monitors: 'monitors',
    cameras: 'cameras',
    'air-conditioners': 'air conditioners',
    refrigerators: 'refrigerators',
    'washing-machines': 'washing machines',
    'air-purifiers': 'air purifiers',
    'bank-savings': 'bank savings',
    'internet-telecom': 'internet and telecom plans',
    supplements: 'supplements',
    cosmetics: 'cosmetics',
    'mother-baby': 'mother and baby items',
    restaurants: 'restaurants',
    cafes: 'cafes',
    hotels: 'hotels',
    homestays: 'homestays',
    'dental-clinics': 'dental clinics',
    'gyms-fitness': 'gyms and fitness centers',
    'spas-aesthetics': 'spas and aesthetic clinics',
    'english-centers': 'English centers',
    'credit-cards': 'credit cards',
    'vps-hosting': 'VPS and hosting plans',
    'real-estate-projects': 'real estate projects',
    'real-estate-developers': 'real estate developers',
    'real-estate-contractors': 'construction contractors',
    'property-management': 'property management firms',
    chains: 'brand chains',
    banks: 'banks',
    'bank-branches': 'bank branches',
    'hosting-providers': 'hosting providers',
    'telecom-providers': 'telecom providers',
    'hospitals-clinics': 'hospitals and clinics',
    schools: 'schools',
  },
};

function sanitizePromptEntity(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeInlineText(
    raw.replace(PROMPT_DASH_RE, '-').replace(PROMPT_OUT_OF_10_RE, ''),
    MAX_PROMPT_ENTITY_LEN * 2,
    true
  );
  if (!cleaned) return undefined;
  if (cleaned.length <= MAX_PROMPT_ENTITY_LEN) return cleaned;
  return `${sliceUtf16Safe(cleaned, MAX_PROMPT_ENTITY_LEN - 3).trimEnd()}...`;
}

function resolvePromptCategoryLabel(
  category: string | undefined,
  locale: AssistantLocale
): string | undefined {
  if (!category) return undefined;
  const key = sanitizeInlineText(category, 48, false).toLowerCase();
  if (!key || UNSAFE_OBJECT_KEYS.has(key)) return undefined;
  const table = PROMPT_CATEGORY_LABELS[locale];
  return Object.hasOwn(table, key)
    ? table[key as CanonicalCategorySlug]
    : sanitizePromptEntity(key);
}

function isCountableCompareSlug(raw: string): boolean {
  return (
    raw.length > 0 &&
    !HAS_CONTROL_CHAR_RE.test(raw) &&
    !HAS_LONE_SURROGATE_RE.test(raw) &&
    !/\s/.test(raw) &&
    !raw.includes('..') &&
    !UNSAFE_OBJECT_KEYS.has(raw.toLowerCase()) &&
    !isUrlOrDomainTerm(raw) &&
    COUNTABLE_COMPARE_SLUG_RE.test(raw)
  );
}

function extractDistinctSafeTraySlugs(ctx: AssistantPageContext): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  forEachOwnArrayEntry(ctx.traySlugs, MAX_TRAY_SLUGS * 2, (entry) => {
    if (typeof entry !== 'string') return;
    const cleaned = sanitizeInlineText(entry, 160, false);
    if (!cleaned || !isCountableCompareSlug(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_TRAY_SLUGS) return false;
  });
  return out;
}

function extractDistinctSafeFilterSlugs(ctx: AssistantPageContext): string[] {
  const rawList =
    readSafeFilter(ctx.filters, 'ids') ?? readSafeFilter(ctx.filters, 'slugs');
  if (!rawList) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of rawList.split(',')) {
    const cleaned = sanitizeInlineText(part, 160, false);
    if (!cleaned || !isCountableCompareSlug(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_TRAY_SLUGS) break;
  }
  return out;
}

function resolvePromptCompareSlugs(
  ctx: AssistantPageContext,
  effectiveCategory: string | undefined
): string[] {
  if (ctx.pageType === 'compare') {
    // Route-level /compare/[versus] owns the comparison; never mix in tray or
    // query slugs when a versus route slug is present.
    if (ctx.slug) {
      return [];
    }
    const filterSlugs = extractDistinctSafeFilterSlugs(ctx);
    if (filterSlugs.length > 0) {
      return filterSlugs.length >= 2 ? filterSlugs : [];
    }
    // Explicit ?empty=1 / ?empty=true suppresses saved-tray restore on /compare.
    const rawEmpty = readSafeFilter(ctx.filters, 'empty')?.toLowerCase();
    if (rawEmpty === '1' || rawEmpty === 'true') {
      return [];
    }
    // Ignore saved tray when /compare explicitly targets a different category.
    if (
      effectiveCategory &&
      ctx.trayCategory &&
      ctx.trayCategory !== effectiveCategory
    ) {
      return [];
    }
    const traySlugs = extractDistinctSafeTraySlugs(ctx);
    return traySlugs.length >= 2 ? traySlugs : [];
  }
  const traySlugs = extractDistinctSafeTraySlugs(ctx);
  return traySlugs.length >= 2 ? traySlugs : [];
}

function boundQuickPrompt(text: string): string {
  const cleaned = sanitizeInlineText(
    text.replace(PROMPT_DASH_RE, '-').replace(PROMPT_OUT_OF_10_RE, ''),
    MAX_QUICK_PROMPT_LEN,
    true
  );
  return sliceUtf16Safe(cleaned, MAX_QUICK_PROMPT_LEN).trim();
}

function readSafeFilter(
  filters: Readonly<Record<string, string>> | undefined,
  key: string
): string | undefined {
  if (!filters || typeof filters !== 'object') return undefined;
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) return undefined;
  try {
    if (!Object.hasOwn(filters, key)) return undefined;
    const raw = filters[key];
    if (typeof raw !== 'string') return undefined;
    const lowerKey = key.toLowerCase();
    const maxLen =
      lowerKey === 'brands'
        ? MAX_BRANDS_FILTER_VALUE_LEN
        : lowerKey === 'ids' || lowerKey === 'slugs' || lowerKey === 'items'
          ? MAX_COMPARE_FILTER_LIST_LEN
          : MAX_FILTER_VALUE_LEN;
    const cleaned = sanitizeInlineText(
      raw.replace(PROMPT_DASH_RE, '-').replace(PROMPT_OUT_OF_10_RE, ''),
      maxLen,
      true
    );
    if (!cleaned || UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase())) {
      return undefined;
    }
    return cleaned;
  } catch {
    return undefined;
  }
}

function isUrlOrDomainTerm(value: string): boolean {
  return FILTER_URL_OR_DOMAIN_RE.test(value);
}

function truncatePromptFilter(cleaned: string): string {
  if (cleaned.length <= MAX_PROMPT_FILTER_LEN) return cleaned;
  return `${sliceUtf16Safe(cleaned, MAX_PROMPT_FILTER_LEN - 3).trimEnd()}...`;
}

function formatFilterEntityLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = sanitizeInlineText(
    raw.replace(PROMPT_DASH_RE, '-').replace(PROMPT_OUT_OF_10_RE, ''),
    MAX_FILTER_VALUE_LEN,
    true
  );
  if (
    !cleaned ||
    UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase()) ||
    isUrlOrDomainTerm(cleaned)
  ) {
    return undefined;
  }
  if (FILTER_SLUG_RE.test(cleaned)) {
    const tokens = cleaned.split(/[-_]+/).filter(Boolean);
    if (tokens.length === 0) return undefined;
    const formatted = tokens
      .map((token) => {
        if (Object.hasOwn(VERSUS_LABEL_WORD_MAP, token)) {
          return VERSUS_LABEL_WORD_MAP[token]!;
        }
        return `${token.charAt(0).toUpperCase()}${token.slice(1)}`;
      })
      .join(' ');
    return truncatePromptFilter(formatted);
  }
  return truncatePromptFilter(cleaned);
}

function formatFilterQueryTerm(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = sanitizeInlineText(
    raw.replace(PROMPT_DASH_RE, '-').replace(PROMPT_OUT_OF_10_RE, ''),
    MAX_FILTER_VALUE_LEN,
    true
  );
  if (
    !cleaned ||
    UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase()) ||
    isUrlOrDomainTerm(cleaned)
  ) {
    return undefined;
  }
  return truncatePromptFilter(cleaned);
}

function formatBrandsFilter(
  filters: Readonly<Record<string, string>>
): string | undefined {
  const rawList =
    readSafeFilter(filters, 'brands') ?? readSafeFilter(filters, 'brand');
  if (!rawList) return undefined;
  const seen = new Set<string>();
  const topLabels: string[] = [];
  for (const part of rawList.split(',')) {
    const label = formatFilterEntityLabel(part);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (topLabels.length < 2) {
      topLabels.push(label);
    }
  }
  if (seen.size === 0) return undefined;
  if (seen.size <= 2) {
    return truncatePromptFilter(topLabels.join(', '));
  }
  const extraCount = seen.size - 2;
  const suffix = ` +${extraCount}`;
  const joined = topLabels.join(', ');
  const maxPrefixLen = MAX_PROMPT_FILTER_LEN - suffix.length;
  if (maxPrefixLen <= 0) {
    return suffix.trim();
  }
  if (joined.length <= maxPrefixLen) {
    return `${joined}${suffix}`;
  }
  if (maxPrefixLen <= 3) {
    return `${sliceUtf16Safe(joined, maxPrefixLen).trimEnd()}${suffix}`;
  }
  const trimmed = sliceUtf16Safe(joined, maxPrefixLen - 3).replace(
    /[,\s]+$/,
    ''
  );
  const prefix = trimmed
    ? `${trimmed}...`
    : sliceUtf16Safe(joined, maxPrefixLen).trimEnd();
  return `${prefix}${suffix}`;
}

function parseFilterVndAmount(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const match = FILTER_VND_COMPACT_RE.exec(trimmed);
  if (!match) return null;
  const numPart = match[1]!;
  const suffix = (match[2] ?? '').toLowerCase();
  let multiplier = 1;
  if (
    suffix === 'm' ||
    suffix === 'tr' ||
    suffix === 'trieu' ||
    suffix === 'triệu'
  ) {
    multiplier = 1_000_000;
  } else if (suffix === 'k' || suffix === 'nghin' || suffix === 'nghìn') {
    multiplier = 1_000;
  }
  const normalized = /^\d{1,3}(?:[.,]\d{3})+$/.test(numPart)
    ? numPart.replace(/[.,]/g, '')
    : numPart.replace(',', '.');
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  const amount = Math.round(parsed * multiplier);
  if (
    !Number.isSafeInteger(amount) ||
    amount < MIN_FILTER_VND_AMOUNT ||
    amount > MAX_FILTER_VND_AMOUNT
  ) {
    return null;
  }
  return amount;
}

function formatVndCompactNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(1).replace(/\.0$/, '');
}

function formatVndAmount(amount: number, locale: AssistantLocale): string {
  if (amount >= 999_500) {
    const millions = formatVndCompactNumber(amount / 1_000_000);
    return locale === 'en' ? `${millions}M VND` : `${millions} triệu`;
  }
  const thousands = Math.round(amount / 1_000);
  return locale === 'en' ? `${thousands}K VND` : `${thousands} nghìn`;
}

function formatBudgetPhrase(
  minRaw: string | undefined,
  maxRaw: string | undefined,
  locale: AssistantLocale
): string | undefined {
  const min = parseFilterVndAmount(minRaw);
  const max = parseFilterVndAmount(maxRaw);
  if (min !== null && max !== null) {
    if (min > max) return undefined;
    if (min === max) {
      const value = formatVndAmount(max, locale);
      return locale === 'en' ? `around ${value}` : `tầm ${value}`;
    }
    if (min >= 999_500 && max >= 999_500) {
      const lo = formatVndCompactNumber(min / 1_000_000);
      const hi = formatVndCompactNumber(max / 1_000_000);
      return locale === 'en'
        ? `from ${lo}M to ${hi}M VND`
        : `từ ${lo} đến ${hi} triệu`;
    }
    if (min < 999_500 && max < 999_500) {
      const lo = Math.round(min / 1_000);
      const hi = Math.round(max / 1_000);
      return locale === 'en'
        ? `from ${lo}K to ${hi}K VND`
        : `từ ${lo} đến ${hi} nghìn`;
    }
    const lo = formatVndAmount(min, locale);
    const hi = formatVndAmount(max, locale);
    return locale === 'en'
      ? `from ${lo.replace(/ VND$/, '')} to ${hi}`
      : `từ ${lo} đến ${hi}`;
  }
  if (max !== null) {
    const value = formatVndAmount(max, locale);
    return locale === 'en' ? `under ${value}` : `dưới ${value}`;
  }
  if (min !== null) {
    const value = formatVndAmount(min, locale);
    return locale === 'en' ? `from ${value}` : `từ ${value}`;
  }
  return undefined;
}

interface ResolvedPromptFilters {
  readonly brand?: string;
  readonly budget?: string;
  readonly location?: string;
  readonly q?: string;
  readonly verdict?: string;
  readonly sort?: string;
  readonly preset?: string;
}

function resolvePromptFilters(
  ctx: AssistantPageContext,
  effectiveCategory: string | undefined,
  isNonRetail: boolean
): ResolvedPromptFilters {
  const filters = ctx.filters;
  if (!filters || typeof filters !== 'object') {
    return {};
  }
  const brand = formatBrandsFilter(filters);
  const rawMaxPrice = readSafeFilter(filters, 'maxprice');
  let dealsBudgetMax: string | undefined;
  if (!rawMaxPrice && ctx.pageType === 'deals') {
    const parsedDealsBudget = parseFilterVndAmount(
      readSafeFilter(filters, 'budget')
    );
    if (parsedDealsBudget !== null) {
      const snapped = sanitizeDealsBudget(parsedDealsBudget);
      if (snapped < DEFAULT_DEALS_MAX_BUDGET_VND) {
        dealsBudgetMax = String(snapped);
      }
    }
  }
  const rawMinPrice = readSafeFilter(filters, 'minprice');
  let budget = formatBudgetPhrase(
    rawMinPrice,
    rawMaxPrice ?? dealsBudgetMax,
    ctx.locale
  );
  if (!budget && ctx.pageType === 'leaderboard' && !isNonRetail) {
    const rawSegment = readSafeFilter(filters, 'segment');
    const parsedSegment = parseLeaderboardSegmentParam(rawSegment);
    if (
      parsedSegment !== 'all' &&
      Object.hasOwn(PROMPT_SEGMENT_LABELS[ctx.locale], parsedSegment)
    ) {
      budget = PROMPT_SEGMENT_LABELS[ctx.locale][parsedSegment];
    }
  }

  let location: string | undefined;
  if (
    (effectiveCategory && isPlaceCategorySlug(effectiveCategory)) ||
    ctx.pageType === 'merchant' ||
    ctx.pageType === 'business'
  ) {
    const rawProvince = readSafeFilter(filters, 'province');
    const provinceLabel = rawProvince
      ? (formatVietnamProvinceLabel(rawProvince, ctx.locale) ??
        formatFilterEntityLabel(rawProvince))
      : undefined;
    const province = formatFilterQueryTerm(provinceLabel);
    if (province) {
      const rawDistrict = readSafeFilter(filters, 'district');
      const districtLabel = rawDistrict
        ? (formatVietnamDistrictLabel(rawDistrict, ctx.locale) ??
          formatFilterEntityLabel(rawDistrict))
        : undefined;
      const district = formatFilterQueryTerm(districtLabel);
      location = district ? `${district}, ${province}` : province;
    }
  }

  const q = formatFilterQueryTerm(readSafeFilter(filters, 'q'));
  const rawVerdict = readSafeFilter(filters, 'verdict')?.toLowerCase();
  let verdict =
    !isNonRetail &&
    rawVerdict &&
    Object.hasOwn(PROMPT_VERDICT_LABELS[ctx.locale], rawVerdict)
      ? PROMPT_VERDICT_LABELS[ctx.locale][rawVerdict]
      : undefined;
  if (!verdict && ctx.pageType === 'deals' && !isNonRetail) {
    const rawSaleMode = readSafeFilter(filters, 'salemode')?.toLowerCase();
    if (
      rawSaleMode &&
      Object.hasOwn(PROMPT_SALE_MODE_LABELS[ctx.locale], rawSaleMode)
    ) {
      verdict = PROMPT_SALE_MODE_LABELS[ctx.locale][rawSaleMode];
    }
  }
  const rawSort = readSafeFilter(filters, 'sort')?.toLowerCase();
  const sortAllowed =
    rawSort &&
    Object.hasOwn(PROMPT_SORT_LABELS[ctx.locale], rawSort) &&
    (!isNonRetail || NON_RETAIL_SAFE_SORT_KEYS.has(rawSort));
  const sort = sortAllowed
    ? PROMPT_SORT_LABELS[ctx.locale][rawSort]
    : undefined;
  const rawPreset = (
    readSafeFilter(filters, 'preset') ?? readSafeFilter(filters, 'persona')
  )?.toLowerCase();
  const canonicalPreset =
    rawPreset && Object.hasOwn(PROMPT_PRESET_ALIASES, rawPreset)
      ? PROMPT_PRESET_ALIASES[rawPreset]!
      : rawPreset;
  const presetAllowed =
    canonicalPreset &&
    Object.hasOwn(PROMPT_PRESET_LABELS[ctx.locale], canonicalPreset) &&
    (!isNonRetail || NON_RETAIL_SAFE_PRESET_KEYS.has(canonicalPreset));
  const preset = presetAllowed
    ? PROMPT_PRESET_LABELS[ctx.locale][canonicalPreset]
    : undefined;

  return {
    ...(brand ? { brand } : {}),
    ...(budget ? { budget } : {}),
    ...(location ? { location } : {}),
    ...(q ? { q } : {}),
    ...(verdict ? { verdict } : {}),
    ...(sort ? { sort } : {}),
    ...(preset ? { preset } : {}),
  };
}

function formatFilterSubject(
  locale: AssistantLocale,
  catLabel: string | undefined,
  brand: string | undefined,
  fallbackNoun: string
): string {
  const noun = catLabel ?? fallbackNoun;
  if (!brand) return noun;
  return locale === 'en' ? `${brand} ${noun}` : `${noun} ${brand}`;
}

function buildFilterScopeSuffix(
  locale: AssistantLocale,
  pf: ResolvedPromptFilters,
  includeBudget: boolean
): string {
  const parts: string[] = [];
  if (includeBudget && pf.budget) parts.push(pf.budget);
  if (pf.location) {
    parts.push(locale === 'en' ? `in ${pf.location}` : `tại ${pf.location}`);
  }
  if (parts.length < 2 && pf.q) {
    parts.push(locale === 'en' ? `matching "${pf.q}"` : `khớp "${pf.q}"`);
  }
  if (parts.length < 2 && pf.preset) {
    parts.push(locale === 'en' ? `for ${pf.preset}` : `cho ${pf.preset}`);
  }
  return parts.length > 0 ? ` ${parts.join(', ')}` : '';
}

const NON_RETAIL_COMPARE_TOKENS: ReadonlySet<string> = new Set([
  // Places
  'restaurant',
  'restaurants',
  'cafe',
  'cafes',
  'hotel',
  'hotels',
  'resort',
  'resorts',
  'homestay',
  'homestays',
  'villa',
  'villas',
  'dentist',
  'dentists',
  'gym',
  'gyms',
  'pilates',
  'spa',
  'spas',
  'aesthetic',
  'aesthetics',
  'dermatology',
  'ielts',
  'toeic',
  'residence',
  'residences',
  'apartment',
  'apartments',
  'condo',
  'condos',
  'condominium',
  'condominiums',
  'hospital',
  'hospitals',
  'clinic',
  'clinics',
  'school',
  'schools',
  'university',
  'universities',
  'academy',
  'academies',
  'college',
  'colleges',
  // Organizations
  'developer',
  'developers',
  'contractor',
  'contractors',
  'vietcombank',
  'techcombank',
  'agribank',
  'sacombank',
  'seabank',
  'eximbank',
  'hdbank',
  'vpbank',
  'mbbank',
  'tpbank',
  'bidv',
  'vib',
  'shb',
  'ocb',
  'msb',
  'acb',
  // Services
  'vps',
  'hosting',
  'telecom',
  'isp',
  'broadband',
  'savings',
  'cashback',
  'visa',
  'mastercard',
  'jcb',
  'amex',
]);

const NON_RETAIL_COMPARE_PHRASES: readonly string[] = [
  'credit-card',
  'credit-cards',
  'term-deposit',
  'term-deposits',
  'medical-center',
  'medical-centers',
  'english-center',
  'english-centers',
  'yoga-studio',
  'yoga-studios',
  'yoga-center',
  'yoga-centers',
  'yoga-club',
  'yoga-clubs',
  'fitness-center',
  'fitness-centers',
  'fitness-club',
  'fitness-clubs',
  'fitness-studio',
  'fitness-studios',
  'california-fitness',
  'elite-fitness',
  'anytime-fitness',
  'real-estate',
  'property-management',
  'bank-branch',
  'bank-branches',
  'bank-savings',
  'internet-telecom',
  'vps-hosting',
  'hosting-provider',
  'hosting-providers',
  'telecom-provider',
  'telecom-providers',
  'nha-hang',
  'khach-san',
  'nha-khoa',
  'phong-tap',
  'phong-gym',
  'tham-my',
  'trung-tam-tieng-anh',
  'trung-tam-yoga',
  'trung-tam-fitness',
  'du-an',
  'khu-do-thi',
  'chung-cu',
  'can-ho-chung-cu',
  'can-ho-cao-cap',
  'can-ho-dich-vu',
  'du-an-can-ho',
  'bat-dong-san',
  'chi-nhanh',
  'phong-giao-dich',
  'benh-vien',
  'phong-kham',
  'truong-hoc',
  'dai-hoc',
  'chu-dau-tu',
  'nha-thau',
  'quan-ly-van-hanh',
  'ngan-hang',
  'vien-thong',
  'nha-mang',
  'cap-quang',
  'lai-suat',
  'the-tin-dung',
];

const RETAIL_BANK_PREFIX_TOKENS: ReadonlySet<string> = new Set([
  'power',
  'data',
  'sound',
  'memory',
]);

const RETAIL_COFFEE_SUFFIX_TOKENS: ReadonlySet<string> = new Set([
  'maker',
  'machine',
  'grinder',
  'bean',
  'beans',
  'pod',
  'pods',
  'capsule',
  'capsules',
]);

const RETAIL_SAVING_PREFIX_TOKENS: ReadonlySet<string> = new Set([
  'energy',
  'power',
  'water',
]);

const RETAIL_DENTAL_SUFFIX_TOKENS: ReadonlySet<string> = new Set([
  'floss',
  'flosser',
  'flossers',
  'pick',
  'picks',
  'chew',
  'chews',
  'treat',
  'treats',
  'brush',
  'brushes',
  'paste',
  'gel',
  'rinse',
  'spray',
  'stick',
  'sticks',
  'kit',
  'kits',
  'irrigator',
  'irrigators',
  'scaler',
  'scalers',
  'wax',
  'water',
]);

const RETAIL_FIBER_PREFIX_TOKENS: ReadonlySet<string> = new Set([
  'carbon',
  'psyllium',
  'dietary',
  'soluble',
  'insoluble',
  'prebiotic',
  'inulin',
  'bamboo',
  'glass',
  'optical',
  'wood',
  'plant',
  'natural',
  'synthetic',
  'aramid',
  'micro',
  'cotton',
  'hemp',
  'linen',
  'wool',
  'oat',
  'acacia',
  'chicory',
  'apple',
  'citrus',
  'wheat',
  'soy',
  'pea',
  'corn',
  'coconut',
]);

const RETAIL_FIBER_SUFFIX_TOKENS: ReadonlySet<string> = new Set([
  'optic',
  'optics',
  'cable',
  'cables',
  'cord',
  'cords',
  'wire',
  'patch',
  'connector',
  'connectors',
  'adapter',
  'adapters',
  'transceiver',
  'transceivers',
  'converter',
  'converters',
  'splicer',
  'cleaver',
  'stripper',
  'tester',
  'checker',
  'laser',
  'supplement',
  'supplements',
  'powder',
  'gummy',
  'gummies',
  'capsule',
  'capsules',
  'tablet',
  'tablets',
  'bar',
  'bars',
  'drink',
  'glass',
  'board',
  'boards',
  'cloth',
  'case',
  'cases',
  'mat',
  'mats',
  'pillow',
  'pillows',
  'fill',
  'sheet',
  'sheets',
  'mesh',
  'tape',
]);

const RETAIL_CA_PHE_PREFIX_PHRASES: readonly string[] = [
  'may-pha-ca-phe',
  'may-xay-ca-phe',
];

const RETAIL_TIET_KIEM_SUFFIX_PHRASES: readonly string[] = [
  'tiet-kiem-dien',
  'tiet-kiem-nuoc',
  'tiet-kiem-nang-luong',
];

function hasNonRetailPhraseWithExclusion(
  padded: string,
  phrase: string,
  excludedPhrases: readonly string[]
): boolean {
  const needle = `-${phrase}-`;
  let searchFrom = 0;
  while (searchFrom < padded.length) {
    const idx = padded.indexOf(needle, searchFrom);
    if (idx < 0) return false;
    const isExcluded = excludedPhrases.some((excl) => {
      const exclNeedle = `-${excl}-`;
      const exclOffset = excl.indexOf(phrase);
      if (exclOffset < 0) return false;
      const start = idx - exclOffset;
      return start >= 0 && padded.startsWith(exclNeedle, start);
    });
    if (!isExcluded) return true;
    searchFrom = idx + phrase.length + 1;
  }
  return false;
}

function isNonRetailAssistantCategory(categorySlug: unknown): boolean {
  return (
    isNonRetailCategoryOrEntity(categorySlug) ||
    isServiceCategorySlug(categorySlug)
  );
}

function normalizeCompareCueText(raw: string): string {
  const cleaned = sanitizeInlineText(raw, 240, true);
  if (!cleaned) return '';
  const collapsed = cleaned
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-');
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed.charCodeAt(start) === 45) start += 1;
  while (end > start && collapsed.charCodeAt(end - 1) === 45) end -= 1;
  return collapsed.slice(start, end);
}

function hasNonRetailTextCue(candidates: readonly string[]): boolean {
  for (const raw of candidates) {
    const normalized = normalizeCompareCueText(raw);
    if (!normalized) continue;
    const padded = `-${normalized}-`;
    for (const phrase of NON_RETAIL_COMPARE_PHRASES) {
      if (padded.includes(`-${phrase}-`)) return true;
    }
    if (
      hasNonRetailPhraseWithExclusion(
        padded,
        'ca-phe',
        RETAIL_CA_PHE_PREFIX_PHRASES
      )
    ) {
      return true;
    }
    if (
      hasNonRetailPhraseWithExclusion(
        padded,
        'tiet-kiem',
        RETAIL_TIET_KIEM_SUFFIX_PHRASES
      )
    ) {
      return true;
    }
    const tokens = normalized.split('-').filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (NON_RETAIL_COMPARE_TOKENS.has(token)) return true;
      if (
        token === 'saving' &&
        !RETAIL_SAVING_PREFIX_TOKENS.has(tokens[i - 1] ?? '')
      ) {
        return true;
      }
      if (
        (token === 'bank' || token === 'banks') &&
        !RETAIL_BANK_PREFIX_TOKENS.has(tokens[i - 1] ?? '')
      ) {
        return true;
      }
      if (
        token === 'coffee' &&
        !RETAIL_COFFEE_SUFFIX_TOKENS.has(tokens[i + 1] ?? '')
      ) {
        return true;
      }
      if (
        token === 'dental' &&
        !RETAIL_DENTAL_SUFFIX_TOKENS.has(tokens[i + 1] ?? '')
      ) {
        return true;
      }
      if (
        token === 'fiber' &&
        !RETAIL_FIBER_PREFIX_TOKENS.has(tokens[i - 1] ?? '') &&
        !RETAIL_FIBER_SUFFIX_TOKENS.has(tokens[i + 1] ?? '')
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasNonRetailCompareCue(
  ctx: AssistantPageContext,
  effectiveCategory: string | undefined,
  extraSlugCandidates: readonly string[] = []
): boolean {
  if (ctx.pageType !== 'compare' || ctx.category || effectiveCategory) {
    return false;
  }
  const candidates: string[] = [];
  if (ctx.slug) candidates.push(ctx.slug);
  if (ctx.title) candidates.push(ctx.title);
  for (const slug of extraSlugCandidates) {
    candidates.push(slug);
  }
  return hasNonRetailTextCue(candidates);
}

export function getAssistantQuickPrompts(
  ctx: AssistantPageContext
): readonly [string, string, string] {
  const base = QUICK_PROMPTS[ctx.locale][ctx.pageType];
  const entity = sanitizePromptEntity(ctx.title);
  const rawFilterCat =
    readSafeFilter(ctx.filters, 'cat') ??
    readSafeFilter(ctx.filters, 'category');
  const effectiveCategory =
    ctx.category ??
    (rawFilterCat && isCanonicalTrayCategorySlug(rawFilterCat.toLowerCase())
      ? rawFilterCat.toLowerCase()
      : undefined);
  const catLabel = resolvePromptCategoryLabel(effectiveCategory, ctx.locale);
  const compareSourceSlugs =
    ctx.pageType === 'compare' || ctx.pageType === 'home'
      ? resolvePromptCompareSlugs(ctx, effectiveCategory)
      : [];
  const compareCount =
    compareSourceSlugs.length >= 2
      ? Math.min(4, compareSourceSlugs.length)
      : null;
  const derivedPair =
    compareSourceSlugs.length === 2
      ? formatComparePairLabels(compareSourceSlugs[0]!, compareSourceSlugs[1]!)
      : null;
  const versusPair =
    ctx.pageType === 'compare'
      ? (parseVersusSlugLabels(ctx.slug) ?? derivedPair)
      : null;
  const homeTrayPair = ctx.pageType === 'home' ? derivedPair : null;
  const homeTrayIsNonRetail =
    ctx.pageType === 'home' && compareSourceSlugs.length >= 2
      ? ctx.trayCategory
        ? isNonRetailAssistantCategory(ctx.trayCategory)
        : hasNonRetailTextCue(compareSourceSlugs)
      : false;
  const usingCompareTray =
    ctx.pageType === 'compare' &&
    !ctx.slug &&
    !effectiveCategory &&
    extractDistinctSafeFilterSlugs(ctx).length === 0 &&
    compareSourceSlugs.length >= 2;
  const isNonRetail =
    isNonRetailAssistantCategory(effectiveCategory) ||
    (usingCompareTray && ctx.trayCategory
      ? isNonRetailAssistantCategory(ctx.trayCategory)
      : hasNonRetailCompareCue(ctx, effectiveCategory, compareSourceSlugs));
  const pf = resolvePromptFilters(ctx, effectiveCategory, isNonRetail);
  const watchlistItems =
    ctx.pageType === 'watchlist' ? extractDistinctSafeWatchlistItems(ctx) : [];
  const watchlistTarget =
    ctx.pageType === 'watchlist'
      ? resolveWatchlistPromptTarget(watchlistItems)
      : null;
  const watchlistHasNonRetailCue =
    ctx.pageType === 'watchlist' &&
    !isNonRetail &&
    !effectiveCategory &&
    watchlistItems.length > 0 &&
    hasNonRetailTextCue(watchlistItems);
  const dirSector =
    ctx.pageType === 'merchant' || ctx.pageType === 'business'
      ? formatDirectoryFilterLabel(readSafeFilter(ctx.filters, 'sector'))
      : undefined;
  const dirType =
    ctx.pageType === 'merchant' || ctx.pageType === 'business'
      ? formatDirectoryFilterLabel(readSafeFilter(ctx.filters, 'type'))
      : undefined;
  const dirRole =
    ctx.pageType === 'business'
      ? formatBusinessRoleFilter(ctx.filters, ctx.locale)
      : undefined;
  const dirPlatform =
    ctx.pageType === 'merchant'
      ? formatMerchantPlatformFilter(ctx.filters)
      : undefined;
  const merchantDirNonRetail =
    ctx.pageType === 'merchant' &&
    (isNonRetail ||
      (!effectiveCategory &&
        hasNonRetailTextCue([dirSector ?? '', dirType ?? '', pf.q ?? ''])));
  const directoryTarget =
    (ctx.pageType === 'merchant' || ctx.pageType === 'business') && !ctx.slug
      ? buildDirectoryTarget(
          ctx.locale,
          ctx.pageType,
          catLabel,
          pf,
          dirSector,
          dirType,
          dirRole,
          dirPlatform
        )
      : null;
  const hasScopedFilters = Boolean(
    pf.brand ||
    pf.budget ||
    pf.location ||
    pf.q ||
    pf.verdict ||
    pf.sort ||
    pf.preset
  );
  const hasHomeFilterState = Boolean(
    catLabel || pf.brand || pf.budget || pf.location || pf.q || pf.preset
  );

  if (ctx.locale === 'en') {
    switch (ctx.pageType) {
      case 'pdv':
        if (isNonRetail) {
          if (entity) {
            return [
              boundQuickPrompt(
                `Are the 5-star reviews for ${entity} authentic or seeded?`
              ),
              boundQuickPrompt(
                `Summarize real customer pros and cons for ${entity}`
              ),
              boundQuickPrompt(
                `Compare ${entity}'s trust and service quality against rivals`
              ),
            ];
          }
          return [
            boundQuickPrompt(
              'Are the 5-star reviews here authentic or seeded?'
            ),
            boundQuickPrompt(
              'Summarize real customer pros and cons for this place or service'
            ),
            boundQuickPrompt(
              'Compare trust and service quality against similar alternatives'
            ),
          ];
        }
        if (entity) {
          return [
            boundQuickPrompt(
              `Should I buy ${entity} now or wait for a better price?`
            ),
            boundQuickPrompt(
              `Summarize real buyer complaints and pros for ${entity}`
            ),
            boundQuickPrompt(
              `Compare ${entity} with closest rivals at this price`
            ),
          ];
        }
        return base;
      case 'compare': {
        if (isNonRetail) {
          if (versusPair) {
            const [labelA, labelB] = versusPair;
            return [
              boundQuickPrompt(
                `Compare ${labelA} vs ${labelB}: which has better quality and trust?`
              ),
              boundQuickPrompt(
                `Compare 5-star review authenticity: ${labelA} vs ${labelB}`
              ),
              boundQuickPrompt(
                `Summarize pros and cons of ${labelA} vs ${labelB}`
              ),
            ];
          }
          const p0 =
            compareCount !== null
              ? boundQuickPrompt(
                  `Which of these ${compareCount} options is most trustworthy?`
                )
              : boundQuickPrompt(
                  'Which option here has the best quality and trust?'
                );
          const p2 = catLabel
            ? boundQuickPrompt(
                `Which ${catLabel} option has the strongest trust profile?`
              )
            : boundQuickPrompt(
                'Compare trust and service quality against alternatives'
              );
          return [
            p0,
            boundQuickPrompt(
              'Compare 5-star review authenticity and real pros and cons'
            ),
            p2,
          ];
        }
        if (versusPair) {
          const [labelA, labelB] = versusPair;
          return [
            boundQuickPrompt(
              `Compare ${labelA} vs ${labelB}: which gives better value?`
            ),
            boundQuickPrompt(
              `Compare 5-star buyer and expert ratings: ${labelA} vs ${labelB}`
            ),
            boundQuickPrompt(
              `Buy now or wait for a price drop: ${labelA} vs ${labelB}?`
            ),
          ];
        }
        const p0 =
          compareCount !== null
            ? boundQuickPrompt(
                `Which of these ${compareCount} options gives the best value for money?`
              )
            : base[0];
        const p2 = catLabel
          ? boundQuickPrompt(
              `Buy now or wait for a price drop on the best ${catLabel}?`
            )
          : base[2];
        return [p0, base[1], p2];
      }
      case 'category':
        if (isNonRetail) {
          const target = hasScopedFilters
            ? `${formatFilterSubject('en', catLabel, pf.brand, 'options')}${buildFilterScopeSuffix('en', pf, true)}`
            : (catLabel ?? 'options in this category');
          const sortHint = pf.sort ? ` (sorted by ${pf.sort})` : '';
          return [
            boundQuickPrompt(
              `Which ${target} earn the most authentic 5-star reviews?`
            ),
            boundQuickPrompt(
              `Summarize real pros and cons across top ${target}`
            ),
            boundQuickPrompt(
              `Compare trust and quality among leading ${target}${sortHint}`
            ),
          ];
        }
        if (hasScopedFilters) {
          const subject = formatFilterSubject(
            'en',
            catLabel,
            pf.brand,
            'picks'
          );
          const scope = buildFilterScopeSuffix('en', pf, true);
          const sortCue = pf.sort ? ` sorted by ${pf.sort}` : '';
          const p0 = boundQuickPrompt(
            `Recommend the top 3 ${subject}${scope}${sortCue}`
          );
          const p1 = pf.verdict
            ? boundQuickPrompt(
                `Which ${subject}${scope} match the ${pf.verdict} verdict?`
              )
            : boundQuickPrompt(
                `Which ${subject}${scope} have real deals below median price?`
              );
          const p2 = boundQuickPrompt(
            `Which ${subject}${scope} have high authentic 5-star ratings?`
          );
          return [p0, p1, p2];
        }
        if (catLabel) {
          return [
            boundQuickPrompt(`Recommend the top 3 ${catLabel} picks right now`),
            boundQuickPrompt(
              `Which ${catLabel} have real deals below median price?`
            ),
            boundQuickPrompt(
              `Which ${catLabel} have high authentic buyer ratings?`
            ),
          ];
        }
        return base;
      case 'leaderboard':
        if (isNonRetail) {
          const target = hasScopedFilters
            ? `${formatFilterSubject('en', catLabel, pf.brand, 'ranked options')}${buildFilterScopeSuffix('en', pf, true)}`
            : (catLabel ?? 'ranked options');
          const sortHint = pf.sort ? ` (${pf.sort})` : '';
          return [
            boundQuickPrompt(
              `Explain the quality pros and cons of the top ${target}${sortHint}`
            ),
            boundQuickPrompt(
              `Which ${target} have the most authentic 5-star reviews?`
            ),
            boundQuickPrompt(
              `Compare trust and consistency among the top ${target}`
            ),
          ];
        }
        if (hasScopedFilters) {
          const subject = formatFilterSubject(
            'en',
            catLabel,
            pf.brand,
            'ranked picks'
          );
          const scope = buildFilterScopeSuffix('en', pf, true);
          const sortCue = pf.sort ? ` (${pf.sort})` : '';
          return [
            boundQuickPrompt(
              `Explain the top ranked ${subject}${scope}${sortCue} differences`
            ),
            boundQuickPrompt(
              `Which ${subject}${scope} pick balances price and 5-star ratings?`
            ),
            base[2],
          ];
        }
        if (catLabel) {
          return [
            boundQuickPrompt(
              `Explain the key differences among the top ranked ${catLabel}`
            ),
            boundQuickPrompt(
              `Which ${catLabel} pick balances price and 5-star ratings best?`
            ),
            base[2],
          ];
        }
        return base;
      case 'deals':
        if (isNonRetail) {
          const target = hasScopedFilters
            ? `${formatFilterSubject('en', catLabel, pf.brand, 'options')}${buildFilterScopeSuffix('en', pf, true)}`
            : (catLabel ?? 'options in this category');
          const sortHint = pf.sort ? ` (${pf.sort})` : '';
          return [
            boundQuickPrompt(
              `Which ${target} have the most authentic 5-star reviews?`
            ),
            boundQuickPrompt(
              `Summarize real pros and cons across top ${target}`
            ),
            boundQuickPrompt(
              `Compare trust and quality among leading ${target}${sortHint}`
            ),
          ];
        }
        if (hasScopedFilters) {
          const subject = formatFilterSubject(
            'en',
            catLabel,
            pf.brand,
            'items'
          );
          const scope = buildFilterScopeSuffix('en', pf, true);
          const verdictCue = pf.verdict ? ` (${pf.verdict})` : '';
          const sortCue = pf.sort ? ` sorted by ${pf.sort}` : '';
          const comboScope = pf.budget ? ` ${pf.budget}` : '';
          return [
            boundQuickPrompt(
              `Which ${subject}${scope} deals${verdictCue} are buy-now vs wait?`
            ),
            boundQuickPrompt(
              `Spot inflated list-price traps in ${subject}${scope}${sortCue}`
            ),
            boundQuickPrompt(
              `Plan a multi-store ${subject}${comboScope} combo cart from trusted stores`
            ),
          ];
        }
        if (catLabel) {
          return [
            boundQuickPrompt(
              `Which ${catLabel} deals today are buy-now vs wait?`
            ),
            base[1],
            boundQuickPrompt(
              `Plan a multi-store ${catLabel} combo cart from trusted stores`
            ),
          ];
        }
        return base;
      case 'watchlist':
        if (isNonRetail) {
          const target = `${formatFilterSubject('en', catLabel, pf.brand, 'options')}${buildFilterScopeSuffix('en', pf, true)}`;
          return [
            boundQuickPrompt(
              `Which ${target} earn the most authentic 5-star reviews?`
            ),
            boundQuickPrompt(`Summarize real pros and cons across ${target}`),
            boundQuickPrompt(`Compare trust and quality among ${target}`),
          ];
        }
        if (watchlistTarget) {
          if (watchlistHasNonRetailCue) {
            const label =
              watchlistTarget.kind === 'single'
                ? watchlistTarget.label
                : watchlistTarget.kind === 'pair'
                  ? `${watchlistTarget.pair[0]} vs ${watchlistTarget.pair[1]}`
                  : watchlistTarget.count === 1
                    ? 'this 1 watched option'
                    : `these ${watchlistTarget.count} watched options`;
            return [
              boundQuickPrompt(
                `Are the 5-star reviews for ${label} authentic?`
              ),
              boundQuickPrompt(`Summarize real pros and cons for ${label}`),
              boundQuickPrompt(`Compare trust and quality for ${label}`),
            ];
          }
          if (watchlistTarget.kind === 'single') {
            const verdictCue = pf.verdict ? ` (${pf.verdict})` : '';
            const comboScope = pf.budget ? ` ${pf.budget}` : '';
            return [
              boundQuickPrompt(
                `Should ${watchlistTarget.label}${verdictCue} be buy-now or wait for a drop?`
              ),
              boundQuickPrompt(
                `How to set a realistic target price for ${watchlistTarget.label}?`
              ),
              boundQuickPrompt(
                `Optimize a multi-store combo cart for ${watchlistTarget.label}${comboScope}`
              ),
            ];
          }
          if (watchlistTarget.kind === 'pair') {
            const [labelA, labelB] = watchlistTarget.pair;
            return [
              boundQuickPrompt(
                `Buy now or wait for a price drop: ${labelA} vs ${labelB}?`
              ),
              boundQuickPrompt(`Set target prices for ${labelA} vs ${labelB}`),
              boundQuickPrompt(
                `Optimize a combo cart for ${labelA} and ${labelB}`
              ),
            ];
          }
          const subject =
            watchlistTarget.count === 1
              ? 'this 1 watched item'
              : `these ${watchlistTarget.count} watched items`;
          return [
            boundQuickPrompt(`Buy now or wait for a drop on ${subject}?`),
            boundQuickPrompt(
              `How to set realistic target prices for ${subject}?`
            ),
            boundQuickPrompt(
              `Optimize a multi-store combo cart for ${subject}`
            ),
          ];
        }
        if (catLabel || hasScopedFilters) {
          const subject = formatFilterSubject(
            'en',
            catLabel,
            pf.brand,
            'picks'
          );
          const scope = buildFilterScopeSuffix('en', pf, true);
          const verdictCue = pf.verdict ? ` (${pf.verdict})` : '';
          const comboScope = pf.budget ? ` ${pf.budget}` : '';
          return [
            boundQuickPrompt(
              `Should ${subject}${scope}${verdictCue} be buy-now or wait for a drop?`
            ),
            boundQuickPrompt(
              `How to set realistic target prices for ${subject}${scope}?`
            ),
            boundQuickPrompt(
              `Optimize a multi-store combo cart for ${subject}${comboScope}`
            ),
          ];
        }
        return base;
      case 'inspect':
        if (pf.q || pf.brand) {
          const term = pf.q ?? pf.brand!;
          return [
            boundQuickPrompt(
              `Check whether "${term}" listings show fake list-price markups`
            ),
            boundQuickPrompt(
              `What trust signals should I verify for "${term}" listings?`
            ),
            boundQuickPrompt(
              `How does Rate filter paid seeding reviews for "${term}"?`
            ),
          ];
        }
        return base;
      case 'business':
        if (ctx.slug && entity) {
          return [
            boundQuickPrompt(
              `Assess the trustworthiness and risk profile of ${entity}`
            ),
            boundQuickPrompt(
              `What do verified customers praise and criticize most about ${entity}?`
            ),
            base[2],
          ];
        }
        if (directoryTarget) {
          return [
            boundQuickPrompt(`Assess trust and risk for ${directoryTarget}`),
            boundQuickPrompt(
              `What do 5-star reviews praise and criticize for ${directoryTarget}?`
            ),
            boundQuickPrompt(`Compare pros and cons among ${directoryTarget}`),
          ];
        }
        return base;
      case 'merchant':
        if (ctx.slug && entity) {
          return [
            boundQuickPrompt(
              `Is ${entity} trustworthy and how authentic are its reviews?`
            ),
            base[1],
            boundQuickPrompt(
              `Should I buy from ${entity} or another verified store?`
            ),
          ];
        }
        if (directoryTarget) {
          if (merchantDirNonRetail) {
            return [
              boundQuickPrompt(
                `Which ${directoryTarget} earn the most authentic 5-star reviews?`
              ),
              boundQuickPrompt(
                `Summarize real pros and cons across ${directoryTarget}`
              ),
              boundQuickPrompt(
                `Compare trust and quality among ${directoryTarget}`
              ),
            ];
          }
          return [
            boundQuickPrompt(
              `Which ${directoryTarget} are trustworthy with authentic 5-star reviews?`
            ),
            boundQuickPrompt(
              `Any fake markup or review seeding among ${directoryTarget}?`
            ),
            boundQuickPrompt(
              `Should I buy from ${directoryTarget} or a rival verified store?`
            ),
          ];
        }
        return base;
      case 'chain':
        if (entity) {
          return [
            boundQuickPrompt(
              `How consistent is service quality across ${entity} branches?`
            ),
            boundQuickPrompt(
              `Which ${entity} locations earn the highest buyer ratings?`
            ),
            base[2],
          ];
        }
        return base;
      case 'reviewer':
        if (entity) {
          return [
            boundQuickPrompt(`What criteria does ${entity} focus on most?`),
            boundQuickPrompt(`Show top-rated items reviewed by ${entity}`),
            base[2],
          ];
        }
        return base;
      case 'home': {
        const hasActiveHomeTray =
          homeTrayPair !== null || compareCount !== null;
        const p2 = homeTrayPair
          ? homeTrayIsNonRetail
            ? boundQuickPrompt(
                `Compare ${homeTrayPair[0]} vs ${homeTrayPair[1]}: which has better quality and trust?`
              )
            : boundQuickPrompt(
                `Compare ${homeTrayPair[0]} vs ${homeTrayPair[1]}: which gives better value?`
              )
          : compareCount !== null
            ? homeTrayIsNonRetail
              ? boundQuickPrompt(
                  `Compare the ${compareCount} items in your tray for quality and trust`
                )
              : boundQuickPrompt(
                  `Compare the ${compareCount} items in your tray for best value`
                )
            : null;
        if (isNonRetail || (!hasHomeFilterState && homeTrayIsNonRetail)) {
          const target = hasHomeFilterState
            ? `${formatFilterSubject('en', catLabel, pf.brand, 'options')}${buildFilterScopeSuffix('en', pf, true)}`
            : 'options on Rate';
          return [
            boundQuickPrompt(
              `Which ${target} earn the most authentic 5-star reviews?`
            ),
            boundQuickPrompt(
              `Summarize real pros and cons across top ${target}`
            ),
            p2 ??
              boundQuickPrompt(`Compare trust and quality among top ${target}`),
          ];
        }
        const subject = hasHomeFilterState
          ? formatFilterSubject('en', catLabel, pf.brand, 'picks')
          : '';
        const scope = hasHomeFilterState
          ? buildFilterScopeSuffix('en', pf, true)
          : '';
        const p0 = hasHomeFilterState
          ? boundQuickPrompt(`Best ${subject}${scope} right now?`)
          : base[0];
        const p1 = hasHomeFilterState
          ? boundQuickPrompt(`Top genuine deals for ${subject}${scope} on Rate`)
          : base[1];
        const resolvedP2 =
          p2 ??
          (!hasActiveHomeTray && hasHomeFilterState
            ? boundQuickPrompt(
                `Compare top ${subject}${scope} by 5-star ratings`
              )
            : base[2]);
        return [p0, p1, resolvedP2];
      }
      default:
        return base;
    }
  }

  switch (ctx.pageType) {
    case 'pdv':
      if (isNonRetail) {
        if (entity) {
          return [
            boundQuickPrompt(
              `Đánh giá 5 sao của ${entity} có thật hay bị seeding?`
            ),
            boundQuickPrompt(
              `Tóm tắt ưu nhược điểm thực tế của ${entity} từ khách hàng`
            ),
            boundQuickPrompt(
              `So sánh độ uy tín và chất lượng của ${entity} với đối thủ`
            ),
          ];
        }
        return [
          boundQuickPrompt(
            'Đánh giá 5 sao ở đây có thật hay có dấu hiệu seeding?'
          ),
          boundQuickPrompt(
            'Tóm tắt ưu nhược điểm thực tế từ khách hàng đã trải nghiệm'
          ),
          boundQuickPrompt(
            'So sánh độ uy tín và chất lượng với lựa chọn tương tự'
          ),
        ];
      }
      if (entity) {
        return [
          boundQuickPrompt(`Nên mua ${entity} ngay hay chờ giảm giá tiếp?`),
          boundQuickPrompt(`Tóm tắt điểm chê thật của ${entity} từ người mua`),
          boundQuickPrompt(`So sánh ${entity} với đối thủ cùng tầm giá`),
        ];
      }
      return base;
    case 'compare': {
      if (isNonRetail) {
        if (versusPair) {
          const [labelA, labelB] = versusPair;
          return [
            boundQuickPrompt(
              `So sánh ${labelA} và ${labelB}: bên nào uy tín và chất lượng hơn?`
            ),
            boundQuickPrompt(
              `So sánh độ thật của đánh giá 5 sao: ${labelA} vs ${labelB}`
            ),
            boundQuickPrompt(
              `Tóm tắt ưu nhược điểm của ${labelA} và ${labelB}`
            ),
          ];
        }
        const p0 =
          compareCount !== null
            ? boundQuickPrompt(
                `Trong ${compareCount} lựa chọn này, bên nào uy tín nhất?`
              )
            : boundQuickPrompt(
                'Trong các lựa chọn này, bên nào uy tín và chất lượng nhất?'
              );
        const p2 = catLabel
          ? boundQuickPrompt(`Lựa chọn ${catLabel} nào có độ tin cậy cao nhất?`)
          : boundQuickPrompt('So sánh độ uy tín và chất lượng với đối thủ');
        return [
          p0,
          boundQuickPrompt(
            'So sánh độ thật của đánh giá 5 sao và ưu nhược điểm'
          ),
          p2,
        ];
      }
      if (versusPair) {
        const [labelA, labelB] = versusPair;
        return [
          boundQuickPrompt(
            `So sánh ${labelA} và ${labelB}: lựa chọn nào đáng tiền hơn?`
          ),
          boundQuickPrompt(
            `So sánh điểm 5 sao người mua và chuyên gia: ${labelA} vs ${labelB}`
          ),
          boundQuickPrompt(
            `Nên mua ngay hay chờ giảm giá giữa ${labelA} và ${labelB}?`
          ),
        ];
      }
      const p0 =
        compareCount !== null
          ? boundQuickPrompt(
              `Trong ${compareCount} lựa chọn này nên chọn mẫu nào đáng tiền nhất?`
            )
          : base[0];
      const p2 = catLabel
        ? boundQuickPrompt(
            `Nên mua ngay hay chờ giảm giá cho ${catLabel} tốt nhất?`
          )
        : base[2];
      return [p0, base[1], p2];
    }
    case 'category':
      if (isNonRetail) {
        const target = hasScopedFilters
          ? `${formatFilterSubject('vi', catLabel, pf.brand, 'đơn vị')}${buildFilterScopeSuffix('vi', pf, true)}`
          : (catLabel ?? 'đơn vị trong danh mục này');
        const sortHint = pf.sort ? ` (${pf.sort})` : '';
        return [
          boundQuickPrompt(
            `Những ${target} nào có điểm 5 sao thật và uy tín nhất?`
          ),
          boundQuickPrompt(
            `Tóm tắt ưu nhược điểm thực tế của ${target} nổi bật`
          ),
          boundQuickPrompt(
            `So sánh độ tin cậy và chất lượng giữa ${target}${sortHint}`
          ),
        ];
      }
      if (hasScopedFilters) {
        const subject = formatFilterSubject(
          'vi',
          catLabel,
          pf.brand,
          'sản phẩm'
        );
        const scope = buildFilterScopeSuffix('vi', pf, true);
        const sortCue = pf.sort ? ` (${pf.sort})` : '';
        const p0 = boundQuickPrompt(
          `Gợi ý top 3 ${subject}${scope}${sortCue} đáng mua nhất`
        );
        const p1 = pf.verdict
          ? boundQuickPrompt(
              `Mẫu ${subject}${scope} nào đang có tín hiệu ${pf.verdict}?`
            )
          : boundQuickPrompt(
              `Mẫu ${subject}${scope} nào có deal thật dưới giá trung vị?`
            );
        const p2 = boundQuickPrompt(
          `Mẫu ${subject}${scope} nào có điểm 5 sao thật cao nhất?`
        );
        return [p0, p1, p2];
      }
      if (catLabel) {
        return [
          boundQuickPrompt(`Gợi ý top 3 ${catLabel} đáng mua nhất hiện tại`),
          boundQuickPrompt(
            `Mẫu ${catLabel} nào đang có deal thật dưới giá trung vị?`
          ),
          boundQuickPrompt(
            `Mẫu ${catLabel} nào được người mua chấm sao cao và ít review ảo?`
          ),
        ];
      }
      return base;
    case 'leaderboard':
      if (isNonRetail) {
        const target = hasScopedFilters
          ? `${formatFilterSubject('vi', catLabel, pf.brand, 'lựa chọn')}${buildFilterScopeSuffix('vi', pf, true)}`
          : (catLabel ?? 'trong bảng xếp hạng');
        const sortHint = pf.sort ? ` (${pf.sort})` : '';
        return [
          boundQuickPrompt(
            `Giải thích ưu nhược điểm của top đầu ${target}${sortHint}`
          ),
          boundQuickPrompt(
            `Lựa chọn ${target} nào có điểm 5 sao thật và ít seeding nhất?`
          ),
          boundQuickPrompt(
            `So sánh độ uy tín và chất lượng giữa các ${target} top đầu`
          ),
        ];
      }
      if (hasScopedFilters) {
        const subject = formatFilterSubject(
          'vi',
          catLabel,
          pf.brand,
          'sản phẩm'
        );
        const scope = buildFilterScopeSuffix('vi', pf, true);
        const sortCue = pf.sort ? ` (${pf.sort})` : '';
        return [
          boundQuickPrompt(
            `Giải thích top đầu bảng xếp hạng ${subject}${scope}${sortCue}`
          ),
          boundQuickPrompt(
            `Mẫu ${subject}${scope} nào cân bằng tốt giữa giá và điểm 5 sao?`
          ),
          base[2],
        ];
      }
      if (catLabel) {
        return [
          boundQuickPrompt(
            `Giải thích top đầu bảng xếp hạng ${catLabel} khác gì nhau`
          ),
          boundQuickPrompt(
            `Mẫu ${catLabel} nào cân bằng tốt nhất giữa giá và điểm sao?`
          ),
          base[2],
        ];
      }
      return base;
    case 'deals':
      if (isNonRetail) {
        const target = hasScopedFilters
          ? `${formatFilterSubject('vi', catLabel, pf.brand, 'đơn vị')}${buildFilterScopeSuffix('vi', pf, true)}`
          : (catLabel ?? 'đơn vị');
        const sortHint = pf.sort ? ` (${pf.sort})` : '';
        return [
          boundQuickPrompt(
            `Những ${target} nào có đánh giá 5 sao thật và uy tín nhất?`
          ),
          boundQuickPrompt(
            `Tóm tắt ưu nhược điểm thực tế của ${target} nổi bật`
          ),
          boundQuickPrompt(
            `So sánh độ uy tín và chất lượng giữa ${target}${sortHint}`
          ),
        ];
      }
      if (hasScopedFilters) {
        const subject = formatFilterSubject(
          'vi',
          catLabel,
          pf.brand,
          'sản phẩm'
        );
        const scope = buildFilterScopeSuffix('vi', pf, true);
        const verdictCue = pf.verdict ? ` (${pf.verdict})` : '';
        const sortCue = pf.sort ? ` (${pf.sort})` : '';
        const comboScope = pf.budget ? ` ${pf.budget}` : '';
        return [
          boundQuickPrompt(
            `Deal ${subject}${scope}${verdictCue} nào nên mua ngay hay chờ?`
          ),
          boundQuickPrompt(
            `Kiểm tra bẫy kê giá giả trong deal ${subject}${scope}${sortCue}`
          ),
          boundQuickPrompt(
            `Gợi ý ghép giỏ combo ${subject}${comboScope} đa gian hàng uy tín`
          ),
        ];
      }
      if (catLabel) {
        return [
          boundQuickPrompt(
            `Deal ${catLabel} nào hôm nay nên mua ngay hay chờ?`
          ),
          base[1],
          boundQuickPrompt(
            `Gợi ý ghép giỏ combo ${catLabel} đa gian hàng uy tín`
          ),
        ];
      }
      return base;
    case 'watchlist':
      if (isNonRetail) {
        const target = `${formatFilterSubject('vi', catLabel, pf.brand, 'đơn vị')}${buildFilterScopeSuffix('vi', pf, true)}`;
        return [
          boundQuickPrompt(
            `Những ${target} nào có đánh giá 5 sao thật và uy tín nhất?`
          ),
          boundQuickPrompt(`Tóm tắt ưu nhược điểm thực tế của ${target}`),
          boundQuickPrompt(`So sánh độ uy tín và chất lượng giữa ${target}`),
        ];
      }
      if (watchlistTarget) {
        if (watchlistHasNonRetailCue) {
          const label =
            watchlistTarget.kind === 'single'
              ? watchlistTarget.label
              : watchlistTarget.kind === 'pair'
                ? `${watchlistTarget.pair[0]} và ${watchlistTarget.pair[1]}`
                : `${watchlistTarget.count} lựa chọn đang theo dõi`;
          return [
            boundQuickPrompt(
              `Đánh giá 5 sao của ${label} có thật và uy tín không?`
            ),
            boundQuickPrompt(`Tóm tắt ưu nhược điểm thực tế của ${label}`),
            boundQuickPrompt(`So sánh độ uy tín và chất lượng của ${label}`),
          ];
        }
        if (watchlistTarget.kind === 'single') {
          const verdictCue = pf.verdict ? ` (${pf.verdict})` : '';
          const comboScope = pf.budget ? ` ${pf.budget}` : '';
          return [
            boundQuickPrompt(
              `Với ${watchlistTarget.label}${verdictCue}, nên mua ngay hay chờ giảm?`
            ),
            boundQuickPrompt(
              `Nên đặt mức giá mục tiêu thế nào cho ${watchlistTarget.label}?`
            ),
            boundQuickPrompt(
              `Tối ưu giỏ combo đa gian hàng cho ${watchlistTarget.label}${comboScope}`
            ),
          ];
        }
        if (watchlistTarget.kind === 'pair') {
          const [labelA, labelB] = watchlistTarget.pair;
          return [
            boundQuickPrompt(
              `Nên mua ngay hay chờ giảm giá: ${labelA} hay ${labelB}?`
            ),
            boundQuickPrompt(
              `Đặt giá mục tiêu thế nào cho ${labelA} và ${labelB}?`
            ),
            boundQuickPrompt(
              `Tối ưu giỏ combo đa gian hàng cho ${labelA} và ${labelB}`
            ),
          ];
        }
        const subject = `${watchlistTarget.count} sản phẩm đang theo dõi`;
        return [
          boundQuickPrompt(`Với ${subject}, nên mua ngay hay chờ giảm giá?`),
          boundQuickPrompt(`Đặt giá mục tiêu thế nào cho ${subject}?`),
          boundQuickPrompt(`Tối ưu giỏ combo đa gian hàng cho ${subject}`),
        ];
      }
      if (catLabel || hasScopedFilters) {
        const subject = formatFilterSubject(
          'vi',
          catLabel,
          pf.brand,
          'sản phẩm'
        );
        const scope = buildFilterScopeSuffix('vi', pf, true);
        const verdictCue = pf.verdict ? ` (${pf.verdict})` : '';
        const comboScope = pf.budget ? ` ${pf.budget}` : '';
        return [
          boundQuickPrompt(
            `Với ${subject}${scope}${verdictCue}, nên mua ngay hay chờ giảm?`
          ),
          boundQuickPrompt(
            `Nên đặt mức giá mục tiêu thế nào cho ${subject}${scope}?`
          ),
          boundQuickPrompt(
            `Tối ưu giỏ combo đa gian hàng cho ${subject}${comboScope}`
          ),
        ];
      }
      return base;
    case 'inspect':
      if (pf.q || pf.brand) {
        const term = pf.q ?? pf.brand!;
        return [
          boundQuickPrompt(`Kiểm tra "${term}" có dấu hiệu giảm giá ảo không?`),
          boundQuickPrompt(
            `Các tín hiệu tin cậy cần xem khi kiểm tra link "${term}"`
          ),
          boundQuickPrompt(`Rate lọc review cày xu cho "${term}" như thế nào?`),
        ];
      }
      return base;
    case 'business':
      if (ctx.slug && entity) {
        return [
          boundQuickPrompt(`Đánh giá độ uy tín và rủi ro của ${entity}`),
          boundQuickPrompt(
            `Người mua khen và chê nhiều nhất điểm gì ở ${entity}?`
          ),
          base[2],
        ];
      }
      if (directoryTarget) {
        return [
          boundQuickPrompt(
            `Đánh giá độ uy tín và rủi ro của ${directoryTarget}`
          ),
          boundQuickPrompt(`Review 5 sao khen và chê gì ở ${directoryTarget}?`),
          boundQuickPrompt(`So sánh ưu nhược điểm giữa ${directoryTarget}`),
        ];
      }
      return base;
    case 'merchant':
      if (ctx.slug && entity) {
        return [
          boundQuickPrompt(
            `${entity} có uy tín không, tỉ lệ review thật bao nhiêu?`
          ),
          base[1],
          boundQuickPrompt(`Nên mua ở ${entity} hay sàn chính hãng khác?`),
        ];
      }
      if (directoryTarget) {
        if (merchantDirNonRetail) {
          return [
            boundQuickPrompt(
              `Những ${directoryTarget} nào có đánh giá 5 sao thật và uy tín nhất?`
            ),
            boundQuickPrompt(
              `Tóm tắt ưu nhược điểm thực tế của ${directoryTarget}`
            ),
            boundQuickPrompt(
              `So sánh độ uy tín và chất lượng giữa ${directoryTarget}`
            ),
          ];
        }
        return [
          boundQuickPrompt(
            `Những ${directoryTarget} nào uy tín, review 5 sao thật nhất?`
          ),
          boundQuickPrompt(
            `Có dấu hiệu kê giá hay seeding ở ${directoryTarget} không?`
          ),
          boundQuickPrompt(
            `Nên mua ở ${directoryTarget} hay sàn chính hãng khác?`
          ),
        ];
      }
      return base;
    case 'chain':
      if (entity) {
        return [
          boundQuickPrompt(
            `Chất lượng dịch vụ ${entity} giữa các chi nhánh ra sao?`
          ),
          boundQuickPrompt(
            `Chi nhánh nào của ${entity} được người dùng đánh giá cao nhất?`
          ),
          base[2],
        ];
      }
      return base;
    case 'reviewer':
      if (entity) {
        return [
          boundQuickPrompt(
            `Phong cách và tiêu chí chấm điểm của ${entity} là gì?`
          ),
          boundQuickPrompt(
            `Những sản phẩm nổi bật nhất từng được ${entity} đánh giá`
          ),
          base[2],
        ];
      }
      return base;
    case 'home': {
      const hasActiveHomeTray = homeTrayPair !== null || compareCount !== null;
      const p2 = homeTrayPair
        ? homeTrayIsNonRetail
          ? boundQuickPrompt(
              `So sánh ${homeTrayPair[0]} và ${homeTrayPair[1]}: bên nào uy tín và chất lượng hơn?`
            )
          : boundQuickPrompt(
              `So sánh ${homeTrayPair[0]} và ${homeTrayPair[1]}: lựa chọn nào đáng tiền hơn?`
            )
        : compareCount !== null
          ? homeTrayIsNonRetail
            ? boundQuickPrompt(
                `So sánh ${compareCount} lựa chọn trong khay về độ uy tín và chất lượng`
              )
            : boundQuickPrompt(
                `So sánh ${compareCount} lựa chọn trong khay để chọn mẫu đáng tiền nhất`
              )
          : null;
      if (isNonRetail || (!hasHomeFilterState && homeTrayIsNonRetail)) {
        const target = hasHomeFilterState
          ? `${formatFilterSubject('vi', catLabel, pf.brand, 'đơn vị')}${buildFilterScopeSuffix('vi', pf, true)}`
          : 'đơn vị trên Rate';
        return [
          boundQuickPrompt(
            `Những ${target} nào có đánh giá 5 sao thật và uy tín nhất?`
          ),
          boundQuickPrompt(
            `Tóm tắt ưu nhược điểm thực tế của ${target} nổi bật`
          ),
          p2 ??
            boundQuickPrompt(`So sánh độ uy tín và chất lượng giữa ${target}`),
        ];
      }
      const subject = hasHomeFilterState
        ? formatFilterSubject('vi', catLabel, pf.brand, 'sản phẩm')
        : '';
      const scope = hasHomeFilterState
        ? buildFilterScopeSuffix('vi', pf, true)
        : '';
      const p0 = hasHomeFilterState
        ? boundQuickPrompt(`Top ${subject}${scope} nào đáng mua nhất hiện tại?`)
        : base[0];
      const p1 = hasHomeFilterState
        ? boundQuickPrompt(`Tìm deal thật ${subject}${scope} trên Rate hôm nay`)
        : base[1];
      const resolvedP2 =
        p2 ??
        (!hasActiveHomeTray && hasHomeFilterState
          ? boundQuickPrompt(`So sánh top ${subject}${scope} theo điểm 5 sao`)
          : base[2]);
      return [p0, p1, resolvedP2];
    }
    default:
      return base;
  }
}

/**
 * Shallow structural equality check for extracted assistant page contexts so
 * background URL/tray syncs can skip redundant React state updates.
 */
export function areAssistantContextsEqual(
  a: AssistantPageContext,
  b: AssistantPageContext
): boolean {
  if (a === b) return true;
  if (
    a.pageType !== b.pageType ||
    a.locale !== b.locale ||
    a.pathname !== b.pathname ||
    a.category !== b.category ||
    a.slug !== b.slug ||
    a.title !== b.title ||
    a.trayCategory !== b.trayCategory
  ) {
    return false;
  }
  const trayA = a.traySlugs;
  const trayB = b.traySlugs;
  if (trayA !== trayB) {
    if (!trayA || !trayB || trayA.length !== trayB.length) return false;
    for (let i = 0; i < trayA.length; i += 1) {
      if (trayA[i] !== trayB[i]) return false;
    }
  }
  const filtersA = a.filters;
  const filtersB = b.filters;
  if (filtersA !== filtersB) {
    if (!filtersA || !filtersB) return false;
    const keysA = Object.keys(filtersA);
    const keysB = Object.keys(filtersB);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.hasOwn(filtersB, key) || filtersA[key] !== filtersB[key]) {
        return false;
      }
    }
  }
  return true;
}

const locationListeners = new Set<() => void>();
let locationNotifyScheduled = false;
let locationTargetWindow: Window | null = null;
let origPushState: History['pushState'] | null = null;
let origReplaceState: History['replaceState'] | null = null;
let wrappedPushState: History['pushState'] | null = null;
let wrappedReplaceState: History['replaceState'] | null = null;

function dispatchLocationListeners(): void {
  locationNotifyScheduled = false;
  const snapshot = [...locationListeners];
  for (const listener of snapshot) {
    try {
      listener();
    } catch {
      // Never let a single subscriber break navigation or sibling listeners.
    }
  }
}

function scheduleLocationNotify(): void {
  if (locationNotifyScheduled || locationListeners.size === 0) return;
  locationNotifyScheduled = true;
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(dispatchLocationListeners);
  } else {
    void Promise.resolve().then(dispatchLocationListeners);
  }
}

function handleWindowLocationEvent(): void {
  scheduleLocationNotify();
}

function installLocationHooks(win: Window): void {
  try {
    win.addEventListener?.('popstate', handleWindowLocationEvent);
    win.addEventListener?.('hashchange', handleWindowLocationEvent);
  } catch {
    // Ignore hostile/non-standard EventTarget implementations.
  }
  try {
    const hist = win.history;
    if (!hist) return;
    if (typeof hist.pushState === 'function') {
      const original = hist.pushState;
      const wrapped: History['pushState'] = function pushStateWrapper(
        this: History,
        ...args: Parameters<History['pushState']>
      ) {
        const result = Reflect.apply(original, this, args);
        scheduleLocationNotify();
        return result;
      };
      hist.pushState = wrapped;
      if (hist.pushState === wrapped) {
        origPushState = original;
        wrappedPushState = wrapped;
      }
    }
  } catch {
    // Frozen or read-only history.pushState: keep popstate/hashchange fallback.
  }
  try {
    const hist = win.history;
    if (!hist) return;
    if (typeof hist.replaceState === 'function') {
      const original = hist.replaceState;
      const wrapped: History['replaceState'] = function replaceStateWrapper(
        this: History,
        ...args: Parameters<History['replaceState']>
      ) {
        const result = Reflect.apply(original, this, args);
        scheduleLocationNotify();
        return result;
      };
      hist.replaceState = wrapped;
      if (hist.replaceState === wrapped) {
        origReplaceState = original;
        wrappedReplaceState = wrapped;
      }
    }
  } catch {
    // Frozen or read-only history.replaceState: keep popstate/hashchange fallback.
  }
}

function uninstallLocationHooks(): void {
  const win = locationTargetWindow;
  locationTargetWindow = null;
  if (!win) {
    origPushState = null;
    origReplaceState = null;
    wrappedPushState = null;
    wrappedReplaceState = null;
    return;
  }
  try {
    win.removeEventListener?.('popstate', handleWindowLocationEvent);
    win.removeEventListener?.('hashchange', handleWindowLocationEvent);
  } catch {
    // Ignore cleanup errors.
  }
  try {
    if (
      win.history &&
      wrappedPushState &&
      origPushState &&
      win.history.pushState === wrappedPushState
    ) {
      win.history.pushState = origPushState;
    }
  } catch {
    // Ignore frozen/read-only history restoration errors.
  }
  try {
    if (
      win.history &&
      wrappedReplaceState &&
      origReplaceState &&
      win.history.replaceState === wrappedReplaceState
    ) {
      win.history.replaceState = origReplaceState;
    }
  } catch {
    // Ignore frozen/read-only history restoration errors.
  }
  origPushState = null;
  origReplaceState = null;
  wrappedPushState = null;
  wrappedReplaceState = null;
}

/**
 * SSR-safe, ref-counted subscription for browser URL/query changes across
 * `pushState`, `replaceState` (used by `/deals` and `/businesses`), `popstate`,
 * and `hashchange`. Listeners run asynchronously on a microtask so callers
 * mutating history during render/effects never trigger state-update warnings.
 */
export function subscribeAssistantLocationChange(
  listener: () => void
): () => void {
  if (typeof window === 'undefined' || typeof listener !== 'function') {
    return () => {};
  }
  if (locationListeners.size === 0) {
    locationTargetWindow = window;
    installLocationHooks(window);
  }
  locationListeners.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    locationListeners.delete(listener);
    if (locationListeners.size === 0) {
      uninstallLocationHooks();
    }
  };
}

export const MAX_ASSISTANT_API_FILTER_VALUE_LEN = 120;

function capCommaSeparatedFilterValue(
  raw: string,
  maxLen: number
): string | undefined {
  let acc = '';
  let firstNonEmpty: string | undefined;
  for (const rawPart of raw.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    if (firstNonEmpty === undefined) {
      firstNonEmpty = part;
    }
    const candidate = acc ? `${acc},${part}` : part;
    if (candidate.length <= maxLen) {
      acc = candidate;
    } else {
      break;
    }
  }
  if (acc) return acc;
  if (!firstNonEmpty) return undefined;
  return sliceUtf16Safe(firstNonEmpty, maxLen).trimEnd() || undefined;
}

/**
 * Returns a request-safe copy of `ctx` matching `PageContextFilterValueSchema`'s
 * 120-character cap for string filter values. Keeps `extractAssistantPageContext`
 * intact locally (up to `MAX_BRANDS_FILTER_VALUE_LEN`) so quick prompts retain
 * accurate `+N` brand counts.
 */
export function toAssistantRequestPageContext(
  ctx: AssistantPageContext
): AssistantPageContext {
  const hasTrayCategory = Object.hasOwn(ctx, 'trayCategory');
  const { trayCategory: _localTrayCategory, ...baseCtx } = ctx;
  void _localTrayCategory;
  const filters = baseCtx.filters;
  if (!filters || typeof filters !== 'object') {
    return hasTrayCategory ? baseCtx : ctx;
  }
  let ownKeys: string[];
  try {
    ownKeys = Object.keys(filters);
  } catch {
    return hasTrayCategory ? baseCtx : ctx;
  }
  let needsTrim = false;
  for (const key of ownKeys) {
    if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
      needsTrim = true;
      break;
    }
    try {
      if (!Object.hasOwn(filters, key)) continue;
      const val = filters[key];
      if (
        typeof val === 'string' &&
        val.length > MAX_ASSISTANT_API_FILTER_VALUE_LEN
      ) {
        needsTrim = true;
        break;
      }
    } catch {
      needsTrim = true;
      break;
    }
  }
  if (!needsTrim) return hasTrayCategory ? baseCtx : ctx;

  const trimmedFilters: Record<string, string> = {};
  for (const key of ownKeys) {
    const lowerKey = key.toLowerCase();
    if (UNSAFE_OBJECT_KEYS.has(lowerKey)) continue;
    let val: unknown;
    try {
      if (!Object.hasOwn(filters, key)) continue;
      val = filters[key];
    } catch {
      continue;
    }
    if (typeof val !== 'string') continue;
    if (val.length <= MAX_ASSISTANT_API_FILTER_VALUE_LEN) {
      trimmedFilters[key] = val;
      continue;
    }
    if (
      lowerKey === 'brands' ||
      lowerKey === 'ids' ||
      lowerKey === 'slugs' ||
      lowerKey === 'items'
    ) {
      const capped = capCommaSeparatedFilterValue(
        val,
        MAX_ASSISTANT_API_FILTER_VALUE_LEN
      );
      if (capped) trimmedFilters[key] = capped;
    } else {
      const capped = sliceUtf16Safe(
        val,
        MAX_ASSISTANT_API_FILTER_VALUE_LEN
      ).trimEnd();
      if (capped) trimmedFilters[key] = capped;
    }
  }
  if (Object.keys(trimmedFilters).length > 0) {
    return { ...baseCtx, filters: trimmedFilters };
  }
  const { filters: _dropped, ...rest } = baseCtx;
  void _dropped;
  return rest;
}

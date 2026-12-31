import {
  getCompareTray,
  isCanonicalTrayCategorySlug,
  sanitizeTraySlug,
} from '@/components/compare/compare-tray';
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
  readonly filters?: Readonly<Record<string, string>>;
}

export interface AssistantPageContextInput {
  readonly pathname?: unknown;
  readonly search?: unknown;
  readonly title?: unknown;
  readonly heading?: unknown;
  readonly traySlugs?: unknown;
  readonly locale?: unknown;
  readonly category?: unknown;
}

const VALID_LOCALES: ReadonlySet<string> = new Set(['vi', 'en']);
const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,159}$/i;
const ALLOWED_FILTER_KEYS: ReadonlySet<string> = new Set([
  'cat',
  'category',
  'brand',
  'sort',
  'preset',
  'verdict',
  'province',
  'district',
  'minprice',
  'maxprice',
  'price',
  'storage',
  'ram',
  'sector',
  'type',
  'q',
  'ids',
  'slugs',
]);

const MAX_PATHNAME_LEN = 240;
const MAX_TITLE_LEN = 140;
const MAX_FILTER_ENTRIES = 8;
const MAX_FILTER_VALUE_LEN = 80;
const MAX_TRAY_SLUGS = 4;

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
  const cleaned = sanitizeInlineText(rawSearch, 512, false);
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
    const val = sanitizeInlineText(rawVal, MAX_FILTER_VALUE_LEN, true);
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
    traySlugs = getCompareTray()
      .map((item) => sanitizeTraySlug(item.slug))
      .filter(Boolean);
  } catch {
    traySlugs = [];
  }
  return {
    pathname,
    search,
    title,
    heading,
    traySlugs,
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
const MAX_VERSUS_SLUG_LEN = 200;
const MAX_VERSUS_LABEL_LEN = 36;
const MAX_QUICK_PROMPT_LEN = 140;
const PROMPT_DASH_RE = /[\u2013\u2014]+/g;
const PROMPT_OUT_OF_10_RE = /\/\s?10(?![\d])/g;
const SAFE_VERSUS_SIDE_RE = /^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/i;
const VERSUS_SPLIT_RE = /-vs-/i;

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
  if (
    !sideA ||
    !sideB ||
    sideA.includes('..') ||
    sideB.includes('..') ||
    !SAFE_VERSUS_SIDE_RE.test(sideA) ||
    !SAFE_VERSUS_SIDE_RE.test(sideB) ||
    UNSAFE_OBJECT_KEYS.has(sideA.toLowerCase()) ||
    UNSAFE_OBJECT_KEYS.has(sideB.toLowerCase()) ||
    sideA.toLowerCase() === sideB.toLowerCase()
  ) {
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

function resolvePromptCompareCount(ctx: AssistantPageContext): number | null {
  if (ctx.traySlugs && ctx.traySlugs.length >= 2) {
    return Math.min(4, ctx.traySlugs.length);
  }
  const rawList = ctx.filters?.ids ?? ctx.filters?.slugs;
  if (!rawList) return null;
  const unique = new Set(
    rawList
      .split(',')
      .map((s) => sanitizeInlineText(s, 80, false).toLowerCase())
      .filter(Boolean)
  );
  return unique.size >= 2 ? Math.min(4, unique.size) : null;
}

function boundQuickPrompt(text: string): string {
  const cleaned = sanitizeInlineText(
    text.replace(PROMPT_DASH_RE, '-').replace(PROMPT_OUT_OF_10_RE, ''),
    MAX_QUICK_PROMPT_LEN,
    true
  );
  return sliceUtf16Safe(cleaned, MAX_QUICK_PROMPT_LEN).trim();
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

function hasNonRetailCompareCue(ctx: AssistantPageContext): boolean {
  if (ctx.pageType !== 'compare' || ctx.category) return false;
  const candidates: string[] = [];
  if (ctx.slug) candidates.push(ctx.slug);
  if (ctx.title) candidates.push(ctx.title);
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

export function getAssistantQuickPrompts(
  ctx: AssistantPageContext
): readonly [string, string, string] {
  const base = QUICK_PROMPTS[ctx.locale][ctx.pageType];
  const entity = sanitizePromptEntity(ctx.title);
  const catLabel = resolvePromptCategoryLabel(ctx.category, ctx.locale);
  const isNonRetail =
    isNonRetailAssistantCategory(ctx.category) || hasNonRetailCompareCue(ctx);
  const compareCount = resolvePromptCompareCount(ctx);
  const versusPair =
    ctx.pageType === 'compare' ? parseVersusSlugLabels(ctx.slug) : null;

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
          const target = catLabel ?? 'options in this category';
          return [
            boundQuickPrompt(
              `Which ${target} earn the most authentic 5-star reviews?`
            ),
            boundQuickPrompt(
              `Summarize common pros and cons across top ${target}`
            ),
            boundQuickPrompt(
              `Compare trust and quality among leading ${target}`
            ),
          ];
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
          const target = catLabel ?? 'ranked options';
          return [
            boundQuickPrompt(
              `Explain the quality pros and cons of the top ${target}`
            ),
            boundQuickPrompt(
              `Which ${target} have the most authentic 5-star reviews?`
            ),
            boundQuickPrompt(
              `Compare trust and consistency among the top ${target}`
            ),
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
          const target = catLabel ?? 'options in this category';
          return [
            boundQuickPrompt(
              `Which ${target} have the most authentic 5-star reviews?`
            ),
            boundQuickPrompt(
              `Summarize real pros and cons across top ${target}`
            ),
            boundQuickPrompt(
              `Compare trust and quality among leading ${target}`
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
      case 'business':
        if (entity) {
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
        return base;
      case 'merchant':
        if (entity) {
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
        const target = catLabel ?? 'đơn vị trong danh mục này';
        return [
          boundQuickPrompt(
            `Những ${target} nào có điểm 5 sao thật và uy tín nhất?`
          ),
          boundQuickPrompt(
            `Tóm tắt ưu nhược điểm chung của các ${target} nổi bật`
          ),
          boundQuickPrompt(
            `So sánh độ tin cậy và chất lượng giữa các ${target} hàng đầu`
          ),
        ];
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
        const target = catLabel ?? 'trong bảng xếp hạng';
        return [
          boundQuickPrompt(
            `Giải thích ưu nhược điểm của top đầu bảng xếp hạng ${target}`
          ),
          boundQuickPrompt(
            `Lựa chọn ${target} nào có điểm 5 sao thật và ít seeding nhất?`
          ),
          boundQuickPrompt(
            `So sánh độ uy tín và chất lượng giữa các ${target} top đầu`
          ),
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
        const target = catLabel ?? 'đơn vị';
        return [
          boundQuickPrompt(
            `Những ${target} nào có đánh giá 5 sao thật và uy tín nhất?`
          ),
          boundQuickPrompt(
            `Tóm tắt ưu nhược điểm thực tế của các ${target} nổi bật`
          ),
          boundQuickPrompt(
            `So sánh độ uy tín và chất lượng giữa các ${target} hàng đầu`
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
    case 'business':
      if (entity) {
        return [
          boundQuickPrompt(`Đánh giá độ uy tín và rủi ro của ${entity}`),
          boundQuickPrompt(
            `Người mua khen và chê nhiều nhất điểm gì ở ${entity}?`
          ),
          base[2],
        ];
      }
      return base;
    case 'merchant':
      if (entity) {
        return [
          boundQuickPrompt(
            `${entity} có uy tín không, tỉ lệ review thật bao nhiêu?`
          ),
          base[1],
          boundQuickPrompt(`Nên mua ở ${entity} hay sàn chính hãng khác?`),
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
    default:
      return base;
  }
}

import {
  getCompareTray,
  isCanonicalTrayCategorySlug,
  sanitizeTraySlug,
} from '@/components/compare/compare-tray';
import {
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  sanitizeInlineText,
} from '@/lib/client-guards';

export type AssistantLocale = 'vi' | 'en' | 'cs';

export type AssistantPageType =
  | 'pdv'
  | 'compare'
  | 'category'
  | 'leaderboard'
  | 'deals'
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
}

const VALID_LOCALES: ReadonlySet<string> = new Set(['vi', 'en', 'cs']);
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
    .replace(/\s*\|\s*Rate\.vn\b.*$/i, '')
    .replace(/\s+-\s+Rate\.vn\b.*$/i, '')
    .trim();
  return stripped || cleanTitle;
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
    if (catParam && isCanonicalTrayCategorySlug(catParam.toLowerCase())) {
      category = catParam.toLowerCase();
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
    business: 'Doanh nghiệp',
    merchant: 'Gian hàng',
    chain: 'Chuỗi cửa hàng',
    reviewer: 'Chuyên gia đánh giá',
    inspect: 'Kiểm tra link',
    home: 'Trang chủ Rate.vn',
  },
  en: {
    pdv: 'Product details',
    compare: 'Compare',
    category: 'Category',
    leaderboard: 'Leaderboard',
    deals: 'Deal Radar',
    business: 'Business',
    merchant: 'Merchant',
    chain: 'Chain',
    reviewer: 'Reviewer',
    inspect: 'Link inspector',
    home: 'Rate.vn Home',
  },
  cs: {
    pdv: 'Detail produktu',
    compare: 'Porovnání',
    category: 'Kategorie',
    leaderboard: 'Žebříček',
    deals: 'Reálné slevy',
    business: 'Podnik',
    merchant: 'Obchod',
    chain: 'Řetězec',
    reviewer: 'Recenzent',
    inspect: 'Kontrola odkazu',
    home: 'Domů Rate.vn',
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
      'Giá hôm nay có phải sale ảo không?',
      'Tóm tắt điểm chê thật từ người mua',
      'So sánh với đối thủ cùng tầm giá',
    ],
    compare: [
      'Trong các máy này nên chọn máy nào đáng tiền nhất?',
      'So sánh điểm người mua (5 sao) và chuyên gia',
      'Chênh lệch giá thật giữa các sàn thế nào?',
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
      'Deal nào hôm nay giảm thật sâu nhất?',
      'Kiểm tra xem có bẫy kê giá rồi giảm không',
      'Lọc nhanh các deal từ gian hàng chính hãng uy tín',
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
      'Tìm deal thật giảm sâu hôm nay trên Rate.vn',
      'So sánh nhanh iPhone 16 Pro Max và Galaxy S25 Ultra',
    ],
  },
  en: {
    pdv: [
      "Is today's price a real deal or fake discount?",
      'Summarize real buyer complaints and pros',
      'Compare with the closest rivals at this price',
    ],
    compare: [
      'Which option here gives the best value for money?',
      'Compare buyer 5-star ratings first, then expert ratings',
      'How do real prices compare across verified stores?',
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
      'Which deals today offer the biggest genuine savings?',
      'Spot any inflated list-price traps to avoid',
      'Highlight deals from verified official stores',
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
      'How does Rate.vn filter out paid seeding reviews?',
    ],
    home: [
      'Best smartphones under 15M VND right now?',
      'Show top genuine deals on Rate.vn today',
      'Compare iPhone 16 Pro Max vs Galaxy S25 Ultra',
    ],
  },
  cs: {
    pdv: [
      'Je dnešní cena reálná sleva, nebo umělé zdražení?',
      'Shrň skutečné výtky a pochvaly kupujících',
      'Porovnej s nejbližšími soupeři v této ceně',
    ],
    compare: [
      'Který model nabízí nejlepší poměr cena a výkon?',
      'Porovnej nejdříve hodnocení kupujících a pak expertů',
      'Jak se liší reálné ceny napříč ověřenými obchody?',
    ],
    category: [
      'Doporuč 3 nejlepší volby v této kategorii',
      'Které modely mají reálnou slevu pod mediánem?',
      'Které položky mají nejvíce autentických recenzí?',
    ],
    leaderboard: [
      'Vysvětli hlavní rozdíly mezi nejlepšími v žebříčku',
      'Který model nejlépe vyvažuje cenu a hodnocení?',
      'Jak si stojí hodnocení kupujících vůči expertům?',
    ],
    deals: [
      'Které dnešní slevy přinášejí největší reálnou úsporu?',
      'Upozorni na podezřelé nafouknuté slevy',
      'Vyber nabídky od ověřených oficiálních obchodů',
    ],
    business: [
      'Zhodnoť důvěryhodnost a riziko tohoto podniku',
      'Co ověření zákazníci nejvíce chválí a kritizují?',
      'Porovnej s podobnými podniky v segmentu',
    ],
    merchant: [
      'Je tento obchod spolehlivý a jaké má autentické recenze?',
      'Jsou tu známky falešných slev nebo placených recenzí?',
      'Vyplatí se koupit tady, nebo v jiném ověřeném obchodě?',
    ],
    chain: [
      'Jak stabilní je kvalita služeb napříč pobočkami?',
      'Které pobočky mají nejvyšší hodnocení zákazníků?',
      'Porovnej ceny a kvalitu s konkurenčními řetězci',
    ],
    reviewer: [
      'Na jaká kritéria se tento recenzent nejvíce zaměřuje?',
      'Ukaž nedávno nejlépe hodnocené produkty',
      'Jak moc se hodnocení shoduje s kupujícími?',
    ],
    inspect: [
      'Jak poznat falešnou slevu na e-shopech',
      'Jaké signály potvrzují důvěryhodnou nabídku?',
      'Jak Rate.vn filtruje placené a umělé recenze?',
    ],
    home: [
      'Jaké telefony mají dnes nejlepší poměr cena a výkon?',
      'Ukaž dnešní nejvýhodnější reálné slevy na Rate.vn',
      'Porovnej iPhone 16 Pro Max a Galaxy S25 Ultra',
    ],
  },
};

export function getAssistantQuickPrompts(
  ctx: AssistantPageContext
): readonly [string, string, string] {
  return QUICK_PROMPTS[ctx.locale][ctx.pageType];
}

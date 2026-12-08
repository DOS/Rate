import { getTranslations } from 'next-intl/server';
import {
  SITE_URL,
  absoluteUrl,
  buildBreadcrumbListNode,
  staticPageJsonLd,
  type BreadcrumbListInputItem,
  type StaticPageType,
} from '@/lib/seo';
import JsonLd from './JsonLd';

const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const WHITESPACE_RE = /\s+/g;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_URL_LENGTH = 2048;
const MAX_BREADCRUMB_ITEMS = 50;

const HOME_FALLBACK_BY_LOCALE: Record<string, string> = {
  vi: 'Trang chủ',
  en: 'Home',
  cs: 'Domů',
};

export interface StaticPageBreadcrumbItem {
  readonly name: string;
  readonly url: string;
}

type TranslatorFn = (key: string) => string;

function sanitizeJsonLdText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

function resolveSafePath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') return '/';
  if (
    rawPath.length === 0 ||
    rawPath.length > MAX_URL_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawPath) ||
    HAS_CONTROL_CHAR_RE.test(rawPath) ||
    !rawPath.startsWith('/') ||
    rawPath.startsWith('//')
  ) {
    return '/';
  }
  return rawPath;
}

async function safeGetTranslations(
  locale: string,
  namespace: string
): Promise<TranslatorFn | null> {
  try {
    return (await getTranslations({ locale, namespace } as Parameters<
      typeof getTranslations
    >[0])) as unknown as TranslatorFn;
  } catch {
    return null;
  }
}

function safeTranslate(
  t: TranslatorFn | null,
  key: string,
  fallback = ''
): string {
  if (!t) return sanitizeJsonLdText(fallback);
  try {
    const resolved = sanitizeJsonLdText(t(key));
    return resolved || sanitizeJsonLdText(fallback);
  } catch {
    return sanitizeJsonLdText(fallback);
  }
}

function resolveBreadcrumbItemUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_URL_LENGTH) return '';
  // Strip lone surrogates before control chars so sequences like
  // \uD800\u0000\uDC00 cannot coalesce into a surrogate pair.
  const cleaned = rawUrl
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned === '/') return SITE_URL;
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) {
    return absoluteUrl(cleaned);
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

function extractBreadcrumbIndices(items: unknown): string[] | null {
  let isArr = false;
  try {
    isArr = Array.isArray(items);
  } catch {
    return null;
  }
  if (!isArr) return null;
  let keys: string[];
  try {
    keys = Object.keys(items as object);
  } catch {
    return null;
  }
  const indices: string[] = [];
  for (const key of keys) {
    if (ARRAY_INDEX_RE.test(key)) {
      indices.push(key);
      if (indices.length >= MAX_BREADCRUMB_ITEMS) break;
    }
  }
  return indices;
}

function readOwnPropertySafe(obj: object, key: string): unknown {
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * `WebPage` JSON-LD for a static or utility page, named and described by the same
 * translation keys as its `<title>` and meta description (DOS/Rate#2254). Opt-in
 * `breadcrumb` or explicit `breadcrumbItems` pairs it with a `BreadcrumbList`
 * node in a single `@graph` without nested `@context`.
 */
export default async function StaticPageJsonLd({
  locale,
  type = 'WebPage',
  path,
  namespace,
  titleKey,
  descriptionKey,
  breadcrumb = false,
  breadcrumbLabel,
  breadcrumbItems,
}: {
  locale: string;
  type?: StaticPageType;
  path: string;
  namespace: string;
  titleKey: string;
  descriptionKey: string;
  breadcrumb?: boolean;
  breadcrumbLabel?: string;
  breadcrumbItems?: ReadonlyArray<StaticPageBreadcrumbItem>;
}) {
  const safeLocale = typeof locale === 'string' ? locale : 'vi';
  const safePath = resolveSafePath(path);
  const explicitBreadcrumbIndices = extractBreadcrumbIndices(breadcrumbItems);
  const hasExplicitBreadcrumbs =
    explicitBreadcrumbIndices !== null && explicitBreadcrumbIndices.length > 0;
  const includeAutoBreadcrumb =
    !hasExplicitBreadcrumbs && breadcrumb === true && safePath !== '/';

  const [t, tNav] = await Promise.all([
    safeGetTranslations(safeLocale, namespace),
    includeAutoBreadcrumb
      ? safeGetTranslations(safeLocale, 'rate.nav')
      : Promise.resolve(null),
  ]);

  const pageTitle = safeTranslate(t, titleKey, 'Rate.vn');
  const pageDescription = safeTranslate(t, descriptionKey, '');
  const pageSchema = staticPageJsonLd({
    type,
    path: safePath,
    name: pageTitle,
    description: pageDescription,
    locale: safeLocale,
  });

  let breadcrumbEntries: BreadcrumbListInputItem[] | null = null;

  if (hasExplicitBreadcrumbs) {
    breadcrumbEntries = [];
    for (const index of explicitBreadcrumbIndices) {
      let entry: unknown;
      try {
        entry = (breadcrumbItems as ReadonlyArray<unknown>)[Number(index)];
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      const name = sanitizeJsonLdText(readOwnPropertySafe(entry, 'name'));
      const item = resolveBreadcrumbItemUrl(readOwnPropertySafe(entry, 'url'));
      if (!name || !item) continue;
      breadcrumbEntries.push({ name, item });
    }
  } else if (includeAutoBreadcrumb) {
    const homeFallback = Object.hasOwn(HOME_FALLBACK_BY_LOCALE, safeLocale)
      ? HOME_FALLBACK_BY_LOCALE[safeLocale]!
      : 'Home';
    const homeLabel = safeTranslate(tNav, 'home', homeFallback);
    const cleanedCustomLabel = sanitizeJsonLdText(breadcrumbLabel);
    const label =
      cleanedCustomLabel ||
      pageTitle.replace(/\s*\|\s*Rate\.vn\s*$/i, '').trim() ||
      pageTitle;
    breadcrumbEntries = [
      { name: homeLabel, item: SITE_URL },
      { name: label, item: absoluteUrl(safePath) },
    ];
  }

  if (!breadcrumbEntries || breadcrumbEntries.length === 0) {
    return <JsonLd data={pageSchema} />;
  }

  const breadcrumbNode = buildBreadcrumbListNode(breadcrumbEntries);
  if (!breadcrumbNode) {
    return <JsonLd data={pageSchema} />;
  }

  const { '@context': _pageContext, ...pageWithoutContext } = pageSchema;
  return (
    <JsonLd
      data={{
        '@context': 'https://schema.org',
        '@graph': [breadcrumbNode, pageWithoutContext],
      }}
    />
  );
}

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
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const WHITESPACE_RE = /\s+/g;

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
  if (typeof rawUrl !== 'string') return '';
  const cleaned = rawUrl
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned === '/') return SITE_URL;
  if (cleaned.startsWith('/') && !cleaned.startsWith('//')) {
    return absoluteUrl(cleaned);
  }
  return cleaned;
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
  const hasExplicitBreadcrumbs =
    Array.isArray(breadcrumbItems) && breadcrumbItems.length > 0;
  const includeAutoBreadcrumb =
    !hasExplicitBreadcrumbs && breadcrumb === true && path !== '/';

  const [t, tNav] = await Promise.all([
    safeGetTranslations(locale, namespace),
    includeAutoBreadcrumb
      ? safeGetTranslations(locale, 'rate.nav')
      : Promise.resolve(null),
  ]);

  const pageTitle = safeTranslate(t, titleKey, 'Rate.vn');
  const pageDescription = safeTranslate(t, descriptionKey, '');
  const pageSchema = staticPageJsonLd({
    type,
    path,
    name: pageTitle,
    description: pageDescription,
    locale,
  });

  let breadcrumbEntries: BreadcrumbListInputItem[] | null = null;

  if (hasExplicitBreadcrumbs) {
    breadcrumbEntries = [];
    for (const entry of breadcrumbItems) {
      if (!entry || typeof entry !== 'object') continue;
      const name = sanitizeJsonLdText(entry.name);
      const item = resolveBreadcrumbItemUrl(entry.url);
      if (!name || !item) continue;
      breadcrumbEntries.push({ name, item });
    }
  } else if (includeAutoBreadcrumb) {
    const homeFallback = HOME_FALLBACK_BY_LOCALE[locale] ?? 'Home';
    const homeLabel = safeTranslate(tNav, 'home', homeFallback);
    const cleanedCustomLabel = sanitizeJsonLdText(breadcrumbLabel);
    const label =
      cleanedCustomLabel ||
      pageTitle.replace(/\s*\|\s*Rate\.vn\s*$/i, '').trim() ||
      pageTitle;
    breadcrumbEntries = [
      { name: homeLabel, item: SITE_URL },
      { name: label, item: absoluteUrl(path) },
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

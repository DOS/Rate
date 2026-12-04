import { getTranslations } from 'next-intl/server';
import {
  SITE_URL,
  absoluteUrl,
  buildBreadcrumbListNode,
  staticPageJsonLd,
  type StaticPageType,
} from '@/lib/seo';
import JsonLd from './JsonLd';

/**
 * `WebPage` JSON-LD for a static or utility page, named and described by the same
 * translation keys as its `<title>` and meta description (DOS/Rate#2254). Opt-in
 * `breadcrumb` pairs it with a `BreadcrumbList` node for non-root routes.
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
}: {
  locale: string;
  type?: StaticPageType;
  path: string;
  namespace: string;
  titleKey: string;
  descriptionKey: string;
  breadcrumb?: boolean;
  breadcrumbLabel?: string;
}) {
  const includeBreadcrumb = breadcrumb === true && path !== '/';
  // The namespace and keys are the page's own metadata keys, which its
  // `generateMetadata` already resolves, so they exist for every locale.
  const [t, tNav] = await Promise.all([
    getTranslations({ locale, namespace } as Parameters<
      typeof getTranslations
    >[0]) as unknown as Promise<(key: string) => string>,
    includeBreadcrumb
      ? (getTranslations({ locale, namespace: 'rate.nav' } as Parameters<
          typeof getTranslations
        >[0]) as unknown as Promise<(key: string) => string>)
      : Promise.resolve(null),
  ]);

  const pageTitle = t(titleKey);
  const pageSchema = staticPageJsonLd({
    type,
    path,
    name: pageTitle,
    description: t(descriptionKey),
    locale,
  });

  if (!includeBreadcrumb || !tNav) {
    return <JsonLd data={pageSchema} />;
  }

  const label =
    breadcrumbLabel?.trim() ||
    pageTitle.replace(/\s*\|\s*Rate\.vn\s*$/i, '').trim() ||
    pageTitle;
  const breadcrumbNode = buildBreadcrumbListNode([
    { name: tNav('home'), item: SITE_URL },
    { name: label, item: absoluteUrl(path) },
  ]);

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

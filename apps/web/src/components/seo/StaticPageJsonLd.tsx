import { getTranslations } from 'next-intl/server';
import { staticPageJsonLd, type StaticPageType } from '@/lib/seo';
import JsonLd from './JsonLd';

/**
 * `WebPage` JSON-LD for a static or utility page, named and described by the same
 * translation keys as its `<title>` and meta description (DOS/Rate#2254).
 */
export default async function StaticPageJsonLd({
  locale,
  type = 'WebPage',
  path,
  namespace,
  titleKey,
  descriptionKey,
}: {
  locale: string;
  type?: StaticPageType;
  path: string;
  namespace: string;
  titleKey: string;
  descriptionKey: string;
}) {
  // The namespace and keys are the page's own metadata keys, which its
  // `generateMetadata` already resolves, so they exist for every locale.
  const t = (await getTranslations({ locale, namespace } as Parameters<
    typeof getTranslations
  >[0])) as unknown as (key: string) => string;
  return (
    <JsonLd
      data={staticPageJsonLd({
        type,
        path,
        name: t(titleKey),
        description: t(descriptionKey),
        locale,
      })}
    />
  );
}

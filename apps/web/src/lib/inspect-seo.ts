import {
  SITE_URL,
  absoluteUrl,
  cleanJsonLdText,
  resolveJsonLdDateModified,
} from '@/lib/seo';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';

export const INSPECT_CANONICAL_URL = absoluteUrl('/inspect');
export const INSPECT_WEBAPP_ID = `${INSPECT_CANONICAL_URL}#webapp`;
export const INSPECT_SPEAKABLE_SELECTORS = [
  'h1',
  '.rate-scoreboard-dark p',
] as const;

const INSPECT_FEATURE_LIST = [
  'Anti-fake-discount e-commerce URL price auditor',
  'Barcode, QR code, and GS1 product origin verifier',
  'Merchant trust and buyer review authenticity analyzer',
] as const;

export function getInspectDateModified(): string | undefined {
  return resolveJsonLdDateModified(STATIC_PAGE_LAST_MODIFIED['/inspect']);
}

export function buildInspectWebApplicationNode(input: {
  readonly locale: string;
  readonly metaTitle: string;
  readonly metaDescription: string;
  readonly dateModified?: string;
}): Record<string, unknown> {
  const alternateName = cleanJsonLdText(
    input.metaTitle.replace(/\s*\|\s*Rate(?:\.vn)?\s*$/i, ''),
    200
  );
  const description = cleanJsonLdText(input.metaDescription, 500);
  return {
    '@type': 'WebApplication',
    '@id': INSPECT_WEBAPP_ID,
    url: INSPECT_CANONICAL_URL,
    name: 'Rate Deep Inspect',
    ...(alternateName ? { alternateName } : {}),
    ...(description ? { description } : {}),
    applicationCategory: 'ShoppingApplication',
    operatingSystem: 'Any',
    browserRequirements: 'Requires JavaScript',
    isAccessibleForFree: true,
    inLanguage: input.locale === 'en' ? 'en' : 'vi',
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'VND',
    },
    featureList: [...INSPECT_FEATURE_LIST],
    provider: { '@id': `${SITE_URL}/#organization` },
    publisher: { '@id': `${SITE_URL}/#organization` },
    ...(input.dateModified ? { dateModified: input.dateModified } : {}),
  };
}

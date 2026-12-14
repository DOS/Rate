import { IntentLink } from '@/components/elementary/IntentLink';
import { BusinessIcon } from './BusinessIcon';
import type { BusinessUiLocale } from './business-labels';

interface ListingCtaCopy {
  readonly viewItemPage: string;
  readonly viewItemPageAria: (name: string) => string;
  readonly externalListingLink: string;
  readonly externalListingLinkAria: (name: string) => string;
}

const LISTING_CTA_COPY_BY_LOCALE: Record<BusinessUiLocale, ListingCtaCopy> = {
  vi: {
    viewItemPage: 'Xem trang đánh giá trên Rate.vn',
    viewItemPageAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `Xem trang đánh giá trên Rate.vn cho ${trimmed}`
        : 'Xem trang đánh giá trên Rate.vn';
    },
    externalListingLink: 'Xem liên kết website',
    externalListingLinkAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `Xem liên kết website của ${trimmed}`
        : 'Xem liên kết website';
    },
  },
  en: {
    viewItemPage: 'View on Rate.vn',
    viewItemPageAria: (name) => {
      const trimmed = name.trim();
      return trimmed ? `View on Rate.vn for ${trimmed}` : 'View on Rate.vn';
    },
    externalListingLink: 'Visit listing link',
    externalListingLinkAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `Visit listing link for ${trimmed}`
        : 'Visit listing link';
    },
  },
  cs: {
    viewItemPage: 'Zobrazit na Rate.vn',
    viewItemPageAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `Zobrazit na Rate.vn: ${trimmed}`
        : 'Zobrazit na Rate.vn';
    },
    externalListingLink: 'Otevřít odkaz nabídky',
    externalListingLinkAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `Otevřít odkaz nabídky: ${trimmed}`
        : 'Otevřít odkaz nabídky';
    },
  },
};

export interface BusinessListingCtaLinkProps {
  readonly locale: BusinessUiLocale;
  readonly listingName: string;
  readonly publicHref: string | null;
  readonly websiteUrl: string | null;
}

const CONTROL_CHAR_RE = /\p{Cc}/u;

export function sanitizeInternalHref(href: string | null): string | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function sanitizeExternalHref(url: string | null): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export default function BusinessListingCtaLink({
  locale,
  listingName,
  publicHref,
  websiteUrl,
}: BusinessListingCtaLinkProps) {
  const copy = LISTING_CTA_COPY_BY_LOCALE[locale];
  const linkClassName =
    'inline-flex items-center gap-[5px] text-[13px] font-semibold text-ink-primary no-underline hover:underline';
  const safePublicHref = sanitizeInternalHref(publicHref);
  const safeWebsiteUrl = sanitizeExternalHref(websiteUrl);

  if (safePublicHref) {
    return (
      <IntentLink
        href={safePublicHref}
        aria-label={copy.viewItemPageAria(listingName)}
        className={linkClassName}
      >
        <span>{copy.viewItemPage}</span>
        <BusinessIcon name="arrowUpRight" aria-hidden="true" size={12} />
      </IntentLink>
    );
  }

  if (safeWebsiteUrl) {
    return (
      <a
        href={safeWebsiteUrl}
        target="_blank"
        rel="noopener noreferrer nofollow"
        aria-label={copy.externalListingLinkAria(listingName)}
        className={linkClassName}
      >
        <span>{copy.externalListingLink}</span>
        <BusinessIcon name="arrowUpRight" aria-hidden="true" size={12} />
      </a>
    );
  }

  return null;
}

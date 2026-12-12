import { BsArrowUpRight } from 'react-icons/bs';
import { Link } from '@/lib/navigation';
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

export default function BusinessListingCtaLink({
  locale,
  listingName,
  publicHref,
  websiteUrl,
}: BusinessListingCtaLinkProps) {
  const copy = LISTING_CTA_COPY_BY_LOCALE[locale];
  const linkClassName =
    'inline-flex items-center gap-[5px] text-[13px] font-semibold text-ink-primary no-underline hover:underline';

  if (publicHref) {
    return (
      <Link
        href={publicHref}
        aria-label={copy.viewItemPageAria(listingName)}
        className={linkClassName}
      >
        <span>{copy.viewItemPage}</span>
        <BsArrowUpRight aria-hidden="true" size={12} />
      </Link>
    );
  }

  if (websiteUrl) {
    return (
      <a
        href={websiteUrl}
        target="_blank"
        rel="noopener noreferrer nofollow"
        aria-label={copy.externalListingLinkAria(listingName)}
        className={linkClassName}
      >
        <span>{copy.externalListingLink}</span>
        <BsArrowUpRight aria-hidden="true" size={12} />
      </a>
    );
  }

  return null;
}

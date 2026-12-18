'use client';

import { useState } from 'react';
import { safeExternalHttpUrl } from '@/lib/client-guards';
import { contentLang } from '@/lib/content-lang';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';

interface ApiListingItem {
  readonly id?: string;
  readonly title?: string;
  readonly price_current?: number | null;
  readonly url?: string | null;
}

export interface MerchantListingsOverflowProps {
  readonly merchantId: string;
  readonly locale: string;
  readonly totalListings: number;
  readonly pageSize: number;
  readonly navAriaLabel: string;
  readonly prevLabel: string;
  readonly nextLabel: string;
  readonly verifySourceLabel: string;
  readonly summaryTemplate: string;
}

function buildWindow(current: number, total: number): number[] {
  if (total <= 5) {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  const start = Math.max(1, Math.min(current - 1, total - 2));
  const end = Math.min(total, start + 2);
  const pages = new Set<number>([1, total]);
  for (let p = start; p <= end; p += 1) pages.add(p);
  return Array.from(pages).sort((a, b) => a - b);
}

function formatPrice(value: number | null | undefined, locale: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return '-';
  }
  const fmtLocale =
    locale === 'en' ? 'en-US' : locale === 'cs' ? 'cs-CZ' : 'vi-VN';
  return `${new Intl.NumberFormat(fmtLocale).format(Math.round(value))} ₫`;
}

/**
 * Lightweight on-demand pager for merchants with >10 listings so `/merchants/[id]`
 * stays ISR-cached (`revalidate = 300`, no `searchParams`) and keeps SSR HTML compact.
 */
export default function MerchantListingsOverflow({
  merchantId,
  locale,
  totalListings,
  pageSize,
  navAriaLabel,
  prevLabel,
  nextLabel,
  verifySourceLabel,
  summaryTemplate,
}: MerchantListingsOverflowProps) {
  const totalPages = Math.max(1, Math.ceil(totalListings / pageSize));
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState<
    Readonly<Record<number, readonly ApiListingItem[]>>
  >({});
  const [loadingPage, setLoadingPage] = useState<number | null>(null);

  if (totalPages <= 1) return null;

  async function goToPage(nextPage: number) {
    const clamped = Math.max(1, Math.min(totalPages, nextPage));
    setPage(clamped);
    if (clamped === 1 || Object.hasOwn(pages, clamped)) {
      setLoadingPage(null);
      return;
    }
    const start = (clamped - 1) * pageSize;
    setLoadingPage(clamped);
    try {
      const res = await fetch(
        `/api/v1/rate/merchants/${encodeURIComponent(merchantId)}?locale=${encodeURIComponent(locale)}&offset=${start}&limit=${pageSize}`,
        { redirect: 'error' }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          data?: { listings?: readonly ApiListingItem[] };
        };
        if (Array.isArray(json?.data?.listings)) {
          const items = json.data.listings;
          setPages((prev) => ({ ...prev, [clamped]: items }));
        }
      }
    } catch {
      // Keep page 1 SSR rows intact on transient network failure.
    } finally {
      setLoadingPage((cur) => (cur === clamped ? null : cur));
    }
  }

  const pageNumbers = buildWindow(page, totalPages);
  const summaryText = summaryTemplate
    .replace('{page}', String(page))
    .replace('{totalPages}', String(totalPages))
    .replace('{total}', String(totalListings));

  const pageItems =
    page > 1 && Object.hasOwn(pages, page) ? (pages[page] ?? []) : [];
  const loading = loadingPage === page;

  return (
    <div>
      {page > 1 && (
        <div className="mt-[12px] flex flex-col gap-[8px]">
          {loading ? (
            <div className={styles.emptyLine}>...</div>
          ) : (
            pageItems.map((item, idx) => {
              const safeUrl = safeExternalHttpUrl(item.url, 2_048);
              return (
                <div
                  key={item.id ?? `p-${page}-${idx}`}
                  className="flex items-center justify-between gap-[10px] rounded-[8px] border border-solid border-border-subtle bg-elevated px-[12px] py-[8px] text-[13px]"
                >
                  <span
                    className="min-w-0 flex-1 truncate font-medium text-fg-primary"
                    lang={contentLang(item.title, locale)}
                  >
                    {item.title || '-'}
                  </span>
                  <strong className="rate-tabular shrink-0 whitespace-nowrap text-fg-primary">
                    {formatPrice(item.price_current, locale)}
                  </strong>
                  {safeUrl ? (
                    <a
                      href={safeUrl}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="inline-flex min-h-[24px] shrink-0 items-center whitespace-nowrap text-[12.5px] font-semibold text-ink-primary no-underline hover:underline"
                    >
                      {verifySourceLabel}
                    </a>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      )}

      <nav
        aria-label={navAriaLabel}
        className={styles.pager}
        data-testid="merchant-listings-pagination"
      >
        <span>{summaryText}</span>
        <div className={styles.pagerBtns}>
          {page > 1 && (
            <button
              type="button"
              onClick={() => void goToPage(page - 1)}
              className={styles.pagerBtn}
              aria-label={prevLabel}
            >
              ←
            </button>
          )}
          {pageNumbers.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => void goToPage(p)}
              className={
                p === page
                  ? `${styles.pagerBtn} ${styles.pagerActive}`
                  : styles.pagerBtn
              }
              aria-current={p === page ? 'page' : undefined}
            >
              {p}
            </button>
          ))}
          {page < totalPages && (
            <button
              type="button"
              onClick={() => void goToPage(page + 1)}
              className={styles.pagerBtn}
              aria-label={nextLabel}
            >
              →
            </button>
          )}
        </div>
      </nav>
    </div>
  );
}

'use client';

import { useRef, useState } from 'react';
import { safeExternalHttpUrl } from '@/lib/client-guards';
import { contentLang } from '@/lib/content-lang';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';

export interface ApiListingItem {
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
  readonly loadErrorLabel?: string;
  readonly retryLabel?: string;
}

export function resolveOverflowErrorCopy(
  locale: string,
  loadErrorLabel?: string,
  retryLabel?: string
): { readonly loadError: string; readonly retry: string } {
  const isEn = locale === 'en';
  return {
    loadError:
      loadErrorLabel?.trim() ||
      (isEn
        ? 'Could not load this page of listings.'
        : 'Không thể tải trang sản phẩm này.'),
    retry: retryLabel?.trim() || (isEn ? 'Try again' : 'Thử lại'),
  };
}

export interface OverflowNavigationDeps {
  readonly merchantId: string;
  readonly locale: string;
  readonly totalPages: number;
  readonly pageSize: number;
  readonly pages: Readonly<Record<number, readonly ApiListingItem[]>>;
  readonly loadingPage: number | null;
  readonly inFlightPages: Set<number>;
  readonly setPage: (page: number) => void;
  readonly setLoadingPage: (
    updater: number | null | ((cur: number | null) => number | null)
  ) => void;
  readonly setPages: (
    updater: (
      prev: Readonly<Record<number, readonly ApiListingItem[]>>
    ) => Readonly<Record<number, readonly ApiListingItem[]>>
  ) => void;
  readonly setFailedPages: (
    updater: (
      prev: Readonly<Record<number, boolean>>
    ) => Readonly<Record<number, boolean>>
  ) => void;
  readonly fetchImpl?: typeof fetch;
}

export async function navigateMerchantOverflowPage(
  nextPage: number,
  deps: OverflowNavigationDeps
): Promise<'cached' | 'in-flight' | 'loaded' | 'failed'> {
  const clamped = Math.max(1, Math.min(deps.totalPages, nextPage));
  deps.setPage(clamped);
  if (clamped === 1 || Object.hasOwn(deps.pages, clamped)) {
    deps.setLoadingPage(null);
    return 'cached';
  }
  if (deps.loadingPage === clamped || deps.inFlightPages.has(clamped)) {
    deps.setLoadingPage(clamped);
    return 'in-flight';
  }
  const start = (clamped - 1) * deps.pageSize;
  deps.inFlightPages.add(clamped);
  deps.setFailedPages((prev) => {
    if (!Object.hasOwn(prev, clamped) || !prev[clamped]) return prev;
    const next = { ...prev };
    delete next[clamped];
    return next;
  });
  deps.setLoadingPage(clamped);
  try {
    const fetchFn = deps.fetchImpl ?? fetch;
    const res = await fetchFn(
      `/api/v1/rate/merchants/${encodeURIComponent(deps.merchantId)}?locale=${encodeURIComponent(deps.locale)}&offset=${start}&limit=${deps.pageSize}`,
      { redirect: 'error' }
    );
    if (res.ok) {
      const json = (await res.json()) as {
        data?: { listings?: readonly ApiListingItem[] };
      };
      if (Array.isArray(json?.data?.listings)) {
        const items = json.data.listings;
        deps.setPages((prev) => ({ ...prev, [clamped]: items }));
        return 'loaded';
      }
    }
    deps.setFailedPages((prev) => ({ ...prev, [clamped]: true }));
    return 'failed';
  } catch {
    // Keep page 1 SSR rows intact and show an inline retry control on failure.
    deps.setFailedPages((prev) => ({ ...prev, [clamped]: true }));
    return 'failed';
  } finally {
    deps.inFlightPages.delete(clamped);
    deps.setLoadingPage((cur) => (cur === clamped ? null : cur));
  }
}

export function MerchantListingsOverflowErrorBanner({
  loadError,
  retry,
  onRetry,
}: {
  readonly loadError: string;
  readonly retry: string;
  readonly onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid="merchant-listings-overflow-error"
      className="flex flex-wrap items-center justify-between gap-[10px] rounded-[8px] border border-solid border-border-subtle bg-elevated px-[12px] py-[8px] text-[13px] text-fg-secondary"
    >
      <span>{loadError}</span>
      <button
        type="button"
        onClick={onRetry}
        data-testid="merchant-listings-overflow-retry"
        className="inline-flex min-h-[44px] shrink-0 cursor-pointer items-center rounded-[6px] border border-solid border-border-subtle bg-surface px-[10px] py-[4px] text-[12.5px] font-semibold text-fg-primary transition-colors hover:bg-elevated focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:min-h-[28px]"
      >
        {retry}
      </button>
    </div>
  );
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
  const fmtLocale = locale === 'en' ? 'en-US' : 'vi-VN';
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
  loadErrorLabel,
  retryLabel,
}: MerchantListingsOverflowProps) {
  const totalPages = Math.max(1, Math.ceil(totalListings / pageSize));
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState<
    Readonly<Record<number, readonly ApiListingItem[]>>
  >({});
  const [loadingPage, setLoadingPage] = useState<number | null>(null);
  const [failedPages, setFailedPages] = useState<
    Readonly<Record<number, boolean>>
  >({});
  const inFlightPagesRef = useRef<Set<number>>(new Set());

  if (totalPages <= 1) return null;

  function goToPage(nextPage: number) {
    return navigateMerchantOverflowPage(nextPage, {
      merchantId,
      locale,
      totalPages,
      pageSize,
      pages,
      loadingPage,
      inFlightPages: inFlightPagesRef.current,
      setPage,
      setLoadingPage,
      setPages,
      setFailedPages,
    });
  }

  const pageNumbers = buildWindow(page, totalPages);
  const summaryText = summaryTemplate
    .replace('{page}', String(page))
    .replace('{totalPages}', String(totalPages))
    .replace('{total}', String(totalListings));

  const pageItems =
    page > 1 && Object.hasOwn(pages, page) ? (pages[page] ?? []) : [];
  const loading = loadingPage === page;
  const hasError =
    page > 1 &&
    !loading &&
    !Object.hasOwn(pages, page) &&
    Object.hasOwn(failedPages, page) &&
    Boolean(failedPages[page]);
  const errorCopy = resolveOverflowErrorCopy(
    locale,
    loadErrorLabel,
    retryLabel
  );

  return (
    <div>
      {page > 1 && (
        <div className="mt-[12px] flex flex-col gap-[8px]">
          {loading ? (
            <div className={styles.emptyLine}>...</div>
          ) : hasError ? (
            <MerchantListingsOverflowErrorBanner
              loadError={errorCopy.loadError}
              retry={errorCopy.retry}
              onRetry={() => void goToPage(page)}
            />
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
                      className="inline-flex min-h-[44px] shrink-0 items-center whitespace-nowrap text-[12.5px] font-semibold text-ink-primary no-underline hover:underline sm:min-h-[24px]"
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

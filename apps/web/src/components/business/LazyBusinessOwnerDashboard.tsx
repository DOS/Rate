'use client';

import React, {
  Component,
  Suspense,
  startTransition,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import type BusinessOwnerDashboard from './BusinessOwnerDashboard';

type BusinessOwnerDashboardModule = typeof import('./BusinessOwnerDashboard');

export type BusinessOwnerDashboardLoader =
  () => Promise<BusinessOwnerDashboardModule>;

export interface RetryableDashboardLoader {
  readonly load: BusinessOwnerDashboardLoader;
  readonly reset: () => void;
  readonly getLazyComponent: () => React.LazyExoticComponent<
    typeof BusinessOwnerDashboard
  >;
}

/**
 * Creates a deduplicated, retryable chunk loader for `BusinessOwnerDashboard`.
 * On any transient chunk-load failure (offline, flaky mobile network, or stale
 * chunk 404 after deploy), clears both the cached promise and `React.lazy`
 * wrapper so the next retry attempt triggers a fresh dynamic import.
 */
export function createRetryableDashboardLoader(
  importer: BusinessOwnerDashboardLoader
): RetryableDashboardLoader {
  let inFlightPromise: Promise<BusinessOwnerDashboardModule> | null = null;
  let lazyComponent: React.LazyExoticComponent<
    typeof BusinessOwnerDashboard
  > | null = null;

  const load: BusinessOwnerDashboardLoader = () => {
    if (!inFlightPromise) {
      const pending = importer().catch((err) => {
        if (inFlightPromise === pending) {
          inFlightPromise = null;
          lazyComponent = null;
        }
        throw err;
      });
      inFlightPromise = pending;
    }
    return inFlightPromise;
  };

  const reset = () => {
    inFlightPromise = null;
    lazyComponent = null;
  };

  const getLazyComponent = () => {
    if (!lazyComponent) {
      lazyComponent = React.lazy(load);
    }
    return lazyComponent;
  };

  return { load, reset, getLazyComponent };
}

const defaultDashboardLoader = createRetryableDashboardLoader(
  () => import('./BusinessOwnerDashboard')
);

let InnerBusinessOwnerDashboard = defaultDashboardLoader.getLazyComponent();

function loadBusinessOwnerDashboard(): Promise<BusinessOwnerDashboardModule> {
  return defaultDashboardLoader.load().catch((err) => {
    InnerBusinessOwnerDashboard = defaultDashboardLoader.getLazyComponent();
    throw err;
  });
}

function resetBusinessOwnerDashboardLoader(): void {
  defaultDashboardLoader.reset();
  InnerBusinessOwnerDashboard = defaultDashboardLoader.getLazyComponent();
}

/**
 * Speculatively starts downloading the `BusinessOwnerDashboard` client chunk.
 */
export function preloadBusinessOwnerDashboard(): void {
  void loadBusinessOwnerDashboard().catch(() => {
    // Ignore speculative preload errors; mount path renders a retry card.
  });
}

type ShellUiLocale = 'vi' | 'en';

interface DashboardShellCopy {
  readonly eyebrow: string;
  readonly pageTitle: string;
  readonly pageSubtitle: string;
  readonly loadingWorkspace: string;
  readonly loadErrorTitle: string;
  readonly loadErrorDescription: string;
  readonly staleChunkHint: string;
  readonly retryButton: string;
  readonly reloadPageButton: string;
}

const SHELL_COPY_BY_LOCALE: Readonly<
  Record<ShellUiLocale, DashboardShellCopy>
> = {
  vi: {
    eyebrow: 'Cổng Doanh nghiệp Rate',
    pageTitle: 'Bảng điều khiển Chủ doanh nghiệp',
    pageSubtitle:
      'Một doanh nghiệp có thể sở hữu và liên kết nhiều sản phẩm, dịch vụ, địa điểm với nhiều vai trò linh hoạt (hãng sản xuất, đại lý, nhà phân phối, đơn vị vận hành).',
    loadingWorkspace: 'Đang tải không gian làm việc doanh nghiệp...',
    loadErrorTitle: 'Không thể tải bảng điều khiển doanh nghiệp',
    loadErrorDescription:
      'Kết nối mạng bị gián đoạn hoặc tệp ứng dụng vừa được cập nhật. Vui lòng thử tải lại không gian làm việc.',
    staleChunkHint:
      'Ứng dụng có thể vừa có phiên bản mới. Hãy tải lại toàn bộ trang để nhận bản cập nhật mới nhất.',
    retryButton: 'Thử tải lại',
    reloadPageButton: 'Tải lại trang',
  },
  en: {
    eyebrow: 'Rate Business Portal',
    pageTitle: 'Business Owner Dashboard',
    pageSubtitle:
      'One business workspace can own and link multiple products, services, and places across hybrid roles (manufacturer, brand, authorized seller, distributor, operator).',
    loadingWorkspace: 'Loading your business workspace...',
    loadErrorTitle: 'Could not load the business dashboard',
    loadErrorDescription:
      'The network connection was interrupted or the app bundle was updated. Please retry loading your workspace.',
    staleChunkHint:
      'A newer version of the app may have been deployed. Reload the page to fetch the latest bundle.',
    retryButton: 'Retry loading',
    reloadPageButton: 'Reload page',
  },
};

function normalizeShellLocale(locale: string): ShellUiLocale {
  return locale === 'en' ? 'en' : 'vi';
}

/**
 * Returns true once an in-place chunk retry has already failed (`retryCount >= 1`),
 * indicating the open tab may be referencing obsolete post-deploy chunk URLs and
 * should surface a full-page reload recovery action.
 */
export function shouldOfferFullPageReload(retryCount: unknown): boolean {
  return (
    typeof retryCount === 'number' &&
    Number.isFinite(retryCount) &&
    retryCount >= 1
  );
}

/**
 * Safely triggers a full-page browser reload to recover from stale hashed chunk
 * URLs after a new deployment. Returns `true` when `window.location.reload()`
 * was invoked and `false` in non-browser or restricted environments.
 */
export function reloadBusinessDashboardPage(
  targetWindow: Pick<Window, 'location'> | null | undefined = typeof window !==
  'undefined'
    ? window
    : undefined
): boolean {
  const location = targetWindow?.location;
  const reload = location?.reload;
  if (!location || typeof reload !== 'function') return false;
  try {
    reload.call(location);
    return true;
  } catch {
    return false;
  }
}

export interface BusinessOwnerDashboardShellProps {
  readonly locale: string;
  readonly error?: boolean;
  readonly retryCount?: number;
  readonly onRetry?: () => void;
  readonly onReloadPage?: () => void;
}

/**
 * Layout-stable SSR shell matching `BusinessOwnerDashboard`'s initial render
 * geometry (header badge, `<h1>`, subtitle, and surface card) so `/business`
 * paints immediately with 0.000 CLS and switches cleanly into a retryable alert
 * card if the deferred dashboard chunk fails to load.
 */
export function BusinessOwnerDashboardShell({
  locale,
  error = false,
  retryCount = 0,
  onRetry,
  onReloadPage,
}: BusinessOwnerDashboardShellProps) {
  const copy = SHELL_COPY_BY_LOCALE[normalizeShellLocale(locale)];
  const headingId = useId();
  const showFullPageReload = shouldOfferFullPageReload(retryCount);
  const handleReloadClick =
    onReloadPage ?? (() => reloadBusinessDashboardPage());

  return (
    <section
      aria-labelledby={headingId}
      className="mx-auto w-full max-w-[1200px] px-[16px] py-[28px]! sm:px-[24px] sm:py-[36px]!"
      data-testid="business-owner-dashboard"
    >
      <header className="mb-[24px] flex flex-wrap items-start justify-between gap-[16px]">
        <div className="min-w-0 flex-1">
          <div className="mb-[8px] flex items-center gap-[8px]">
            <span
              data-slot="badge"
              className="rounded-[6px] border-ink-primary/25 bg-brand-bg text-ink-primary"
            >
              <svg
                stroke="currentColor"
                fill="currentColor"
                strokeWidth="0"
                viewBox="0 0 16 16"
                height="1em"
                width="1em"
                aria-hidden="true"
              >
                <use href="/img/home-icons.svg?v=1#home-icon-building" />
              </svg>
              <span>{copy.eyebrow}</span>
            </span>
          </div>
          <h1
            id={headingId}
            className="m-[0px]! text-[26px]! leading-[1.2]! font-bold! text-fg-primary! sm:text-[32px]!"
          >
            {copy.pageTitle}
          </h1>
          <p className="mt-[8px]! mb-[0px]! max-w-[760px] text-[14px]! leading-[1.55]! text-fg-secondary!">
            {copy.pageSubtitle}
          </p>
        </div>
      </header>

      {error ? (
        <div
          data-slot="card"
          data-testid="business-dashboard-error-card"
          role="alert"
          className="rounded-[14px] bg-surface"
        >
          <div
            data-slot="card-content"
            className="flex flex-col items-center gap-[12px] px-[16px] py-[40px] text-center"
          >
            <svg
              stroke="currentColor"
              fill="currentColor"
              strokeWidth="0"
              viewBox="0 0 16 16"
              height={28}
              width={28}
              aria-hidden="true"
              className="text-status-warn-fg"
            >
              <use href="/img/home-icons.svg?v=1#home-icon-exclamationTriangle" />
            </svg>
            <h2 className="m-[0px]! text-[18px]! font-bold! text-fg-primary!">
              {copy.loadErrorTitle}
            </h2>
            <p className="m-[0px]! max-w-[520px] text-[14px]! leading-[1.55]! text-fg-secondary!">
              {copy.loadErrorDescription}
            </p>
            {showFullPageReload ? (
              <p
                data-testid="business-dashboard-stale-chunk-hint"
                className="m-[0px]! max-w-[520px] text-[13px]! leading-[1.5]! text-fg-secondary!"
              >
                {copy.staleChunkHint}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-center gap-[10px]">
              {showFullPageReload ? (
                <button
                  type="button"
                  data-slot="button"
                  data-testid="business-dashboard-reload-btn"
                  onClick={handleReloadClick}
                  className="min-h-[44px] rounded-[var(--rate-radius-btn)] bg-brand px-[16px] text-[14px] leading-tight text-brand-fg hover:bg-brand-hover hover:text-brand-fg sm:min-h-10"
                >
                  {copy.reloadPageButton}
                </button>
              ) : null}
              <button
                type="button"
                data-slot="button"
                data-testid="business-dashboard-retry-btn"
                onClick={onRetry}
                className={
                  showFullPageReload
                    ? 'min-h-[44px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-default bg-surface px-[16px] text-[14px] leading-tight text-fg-primary hover:bg-elevated sm:min-h-10'
                    : 'min-h-[44px] rounded-[var(--rate-radius-btn)] bg-brand px-[16px] text-[14px] leading-tight text-brand-fg hover:bg-brand-hover hover:text-brand-fg sm:min-h-10'
                }
              >
                {copy.retryButton}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div
          data-slot="card"
          data-testid="business-loading-card"
          aria-busy="true"
          className="rounded-[14px] bg-surface"
        >
          <div
            data-slot="card-content"
            role="status"
            aria-live="polite"
            className="px-[16px] py-[40px] text-center text-[14px] text-fg-secondary"
          >
            {copy.loadingWorkspace}
          </div>
        </div>
      )}
    </section>
  );
}

export interface BusinessOwnerDashboardErrorBoundaryProps {
  readonly renderFallback: (retry: () => void) => ReactNode;
  readonly onRetry?: () => void;
  readonly children?: ReactNode;
}

interface BusinessOwnerDashboardErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Catches chunk-load or runtime render errors inside the deferred
 * `BusinessOwnerDashboard` subtree and presents a retryable error shell so the
 * user can recover without reloading the entire page.
 */
export class BusinessOwnerDashboardErrorBoundary extends Component<
  BusinessOwnerDashboardErrorBoundaryProps,
  BusinessOwnerDashboardErrorBoundaryState
> {
  state: BusinessOwnerDashboardErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): BusinessOwnerDashboardErrorBoundaryState {
    return { hasError: true };
  }

  private readonly handleRetry = () => {
    this.setState({ hasError: false });
    this.props.onRetry?.();
  };

  override render() {
    if (this.state.hasError) {
      return this.props.renderFallback(this.handleRetry);
    }
    return this.props.children;
  }
}

/**
 * Subscribes to `window`'s `beforeprint` event while the SSR shell is still
 * active so printing retries mounting the full dashboard cleanly.
 */
export function observeBeforePrintMount(onMount: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }

  let settled = false;
  let listenerAttached = false;

  const detach = () => {
    if (
      listenerAttached &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener !== 'function'
    ) {
      listenerAttached = false;
      return;
    }
    if (listenerAttached && typeof window !== 'undefined') {
      listenerAttached = false;
      try {
        window.removeEventListener('beforeprint', trigger);
      } catch {
        // Ignore cleanup errors in non-standard environments.
      }
    }
  };

  const trigger = () => {
    if (settled) return;
    settled = true;
    detach();
    onMount();
  };

  try {
    window.addEventListener('beforeprint', trigger);
    listenerAttached = true;
  } catch {
    return () => {};
  }

  return () => {
    if (settled) return;
    settled = true;
    detach();
  };
}

export type LazyBusinessOwnerDashboardProps = ComponentProps<
  typeof BusinessOwnerDashboard
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Client-side `React.lazy` loader for `BusinessOwnerDashboard` on `/business`
 * (DOS/Rate#4844).
 *
 * Splits the 2,716-line owner dashboard out of the synchronous `/business`
 * initial JS bundle while rendering an exact SSR-parity shell (zero hydration
 * mismatch, 0.000 CLS) and providing a retryable chunk-load error boundary.
 */
export function LazyBusinessOwnerDashboard({
  ssrFallback,
  children,
  ...dashboardProps
}: LazyBusinessOwnerDashboardProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const isMountedRef = useRef(true);
  const attemptIdRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const requestMount = useCallback(() => {
    const attemptId = ++attemptIdRef.current;
    void loadBusinessOwnerDashboard()
      .then(() => {
        if (!isMountedRef.current || attemptId !== attemptIdRef.current) return;
        startTransition(() => {
          setLoadError(false);
          setShouldMount(true);
        });
      })
      .catch(() => {
        if (!isMountedRef.current || attemptId !== attemptIdRef.current) return;
        setShouldMount(false);
        setLoadError(true);
      });
  }, []);

  const handleRetry = useCallback(() => {
    attemptIdRef.current += 1;
    resetBusinessOwnerDashboardLoader();
    setLoadError(false);
    setShouldMount(false);
    setRetryNonce((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (shouldMount || loadError) return;
    const stopPrint = observeBeforePrintMount(requestMount);
    requestMount();
    return () => {
      stopPrint();
    };
  }, [shouldMount, loadError, retryNonce, requestMount]);

  const resolvedFallback = ssrFallback ?? children ?? (
    <BusinessOwnerDashboardShell locale={dashboardProps.locale} />
  );

  const handleReloadPage = useCallback(() => {
    reloadBusinessDashboardPage();
  }, []);

  const renderErrorShell = useCallback(
    (retry: () => void) => (
      <BusinessOwnerDashboardShell
        locale={dashboardProps.locale}
        error
        retryCount={retryNonce}
        onRetry={retry}
        onReloadPage={handleReloadPage}
      />
    ),
    [dashboardProps.locale, retryNonce, handleReloadPage]
  );

  return (
    <div data-lazy-section="business-owner-dashboard">
      {loadError ? (
        <BusinessOwnerDashboardShell
          locale={dashboardProps.locale}
          error
          retryCount={retryNonce}
          onRetry={handleRetry}
          onReloadPage={handleReloadPage}
        />
      ) : shouldMount ? (
        <BusinessOwnerDashboardErrorBoundary
          key={retryNonce}
          renderFallback={renderErrorShell}
          onRetry={handleRetry}
        >
          <Suspense fallback={resolvedFallback}>
            <InnerBusinessOwnerDashboard {...dashboardProps} />
          </Suspense>
        </BusinessOwnerDashboardErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyBusinessOwnerDashboard;

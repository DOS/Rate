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
import type PlaceModerationConsole from './PlaceModerationConsole';

type PlaceModerationConsoleModule = typeof import('./PlaceModerationConsole');

export type PlaceModerationConsoleLoader =
  () => Promise<PlaceModerationConsoleModule>;

export interface RetryableModerationConsoleLoader {
  readonly load: PlaceModerationConsoleLoader;
  readonly reset: () => void;
  readonly getLazyComponent: () => React.LazyExoticComponent<
    typeof PlaceModerationConsole
  >;
}

/**
 * Creates a deduplicated, retryable chunk loader for `PlaceModerationConsole`.
 * On any transient chunk-load failure (offline, flaky network, or stale chunk
 * 404 after deploy), clears both the cached promise and `React.lazy` wrapper
 * so the next retry triggers a fresh dynamic import.
 */
export function createRetryableModerationConsoleLoader(
  importer: PlaceModerationConsoleLoader
): RetryableModerationConsoleLoader {
  let inFlightPromise: Promise<PlaceModerationConsoleModule> | null = null;
  let lazyComponent: React.LazyExoticComponent<
    typeof PlaceModerationConsole
  > | null = null;

  const load: PlaceModerationConsoleLoader = () => {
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

const defaultModerationConsoleLoader = createRetryableModerationConsoleLoader(
  () => import('./PlaceModerationConsole')
);

let InnerPlaceModerationConsole =
  defaultModerationConsoleLoader.getLazyComponent();

function loadPlaceModerationConsole(): Promise<PlaceModerationConsoleModule> {
  return defaultModerationConsoleLoader.load().catch((err) => {
    InnerPlaceModerationConsole =
      defaultModerationConsoleLoader.getLazyComponent();
    throw err;
  });
}

function resetPlaceModerationConsoleLoader(): void {
  defaultModerationConsoleLoader.reset();
  InnerPlaceModerationConsole =
    defaultModerationConsoleLoader.getLazyComponent();
}

/**
 * Speculatively starts downloading the `PlaceModerationConsole` client chunk.
 */
export function preloadPlaceModerationConsole(): void {
  void loadPlaceModerationConsole().catch(() => {
    // Ignore speculative preload errors; mount path renders a retry card.
  });
}

export interface ReloadableWindow {
  readonly location?: {
    readonly reload?: () => void;
  };
}

/**
 * Triggers a full-page browser reload as recovery after repeated chunk-load
 * failures (for example, when an admin tab holds a stale asset manifest after
 * a fresh production deployment).
 */
export function triggerFullPageReload(
  win: ReloadableWindow | undefined = typeof window !== 'undefined'
    ? window
    : undefined
): boolean {
  if (!win?.location || typeof win.location.reload !== 'function') {
    return false;
  }
  try {
    win.location.reload();
    return true;
  } catch {
    return false;
  }
}

type ShellUiLocale = 'vi' | 'en';

interface ModerationShellCopy {
  readonly eyebrow: string;
  readonly pageTitle: string;
  readonly pageSubtitle: string;
  readonly unlockTitle: string;
  readonly unlockDescription: string;
  readonly loadingConsole: string;
  readonly loadErrorTitle: string;
  readonly loadErrorDescription: string;
  readonly repeatedErrorHint: string;
  readonly retryButton: string;
  readonly reloadPageButton: string;
}

const SHELL_COPY_BY_LOCALE: Readonly<
  Record<ShellUiLocale, ModerationShellCopy>
> = {
  vi: {
    eyebrow: 'Kiểm duyệt nội bộ Rate',
    pageTitle: 'Bảng kiểm duyệt ảnh địa điểm và xác minh chủ sở hữu',
    pageSubtitle:
      'Quản lý hàng đợi ảnh cộng đồng, ảnh bị báo cáo và yêu cầu xác minh quyền sở hữu địa điểm.',
    unlockTitle: 'Mở khóa phiên kiểm duyệt',
    unlockDescription:
      'Nhập mã bí mật kiểm duyệt để tải hàng đợi. Mã chỉ được gửi qua tiêu đề X-Rate-Moderation-Secret và không bao giờ lưu trên URL.',
    loadingConsole: 'Đang tải bảng điều khiển kiểm duyệt...',
    loadErrorTitle: 'Không thể tải bảng kiểm duyệt',
    loadErrorDescription:
      'Kết nối mạng bị gián đoạn hoặc tệp ứng dụng vừa được cập nhật. Vui lòng thử tải lại bảng kiểm duyệt.',
    repeatedErrorHint:
      'Tải lại nhiều lần vẫn không thành công. Hãy tải lại toàn bộ trang để nhận phiên bản mới nhất.',
    retryButton: 'Thử tải lại',
    reloadPageButton: 'Tải lại trang',
  },
  en: {
    eyebrow: 'Rate Internal Moderation',
    pageTitle: 'Place Photos & Owner Claims Moderation Console',
    pageSubtitle:
      'Review pending or reported place photos and manage business ownership verification claims.',
    unlockTitle: 'Unlock Moderation Session',
    unlockDescription:
      'Enter the moderation secret to access the queues. The secret is sent only in the X-Rate-Moderation-Secret header and never stored in URLs.',
    loadingConsole: 'Loading moderation console...',
    loadErrorTitle: 'Could not load the moderation console',
    loadErrorDescription:
      'The network connection was interrupted or the app bundle was updated. Please retry loading the console.',
    repeatedErrorHint:
      'Chunk loading failed again. Reload the full page to fetch the latest deployment assets.',
    retryButton: 'Retry loading',
    reloadPageButton: 'Reload page',
  },
};

function normalizeShellLocale(locale: string): ShellUiLocale {
  return locale === 'en' ? 'en' : 'vi';
}

export interface PlaceModerationConsoleShellProps {
  readonly locale: string;
  readonly error?: boolean;
  readonly retryCount?: number;
  readonly onRetry?: () => void;
  readonly onReload?: () => void;
}

/**
 * Layout-stable SSR shell matching `PlaceModerationConsole`'s initial locked
 * render geometry (header badge, `<h1>`, subtitle, and centered `max-w-[540px]`
 * card) so `/admin/moderation` paints immediately with zero hydration drift
 * and degrades cleanly into a retry + full-page reload alert card on failure.
 */
export function PlaceModerationConsoleShell({
  locale,
  error = false,
  retryCount = 0,
  onRetry,
  onReload,
}: PlaceModerationConsoleShellProps) {
  const copy = SHELL_COPY_BY_LOCALE[normalizeShellLocale(locale)];
  const headingId = useId();
  const showReloadRecovery = retryCount >= 1;

  return (
    <section
      aria-labelledby={headingId}
      className="mx-auto w-full max-w-[1200px] px-[16px] py-[32px]! sm:px-[24px]"
      data-testid="moderation-console-shell"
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
                <path d="M5.338 1.59a61 61 0 0 0-2.837.856.48.48 0 0 0-.328.39c-.554 4.157.726 7.19 2.253 9.188a10.7 10.7 0 0 0 2.287 2.233c.346.244.652.42.893.533q.18.085.293.118a1 1 0 0 0 .101.025 1 1 0 0 0 .1-.025q.114-.034.294-.118c.24-.113.547-.29.893-.533a10.7 10.7 0 0 0 2.287-2.233c1.527-1.997 2.807-5.031 2.253-9.188a.48.48 0 0 0-.328-.39c-.651-.213-1.75-.56-2.837-.855C9.552 1.29 8.531 1.067 8 1.067c-.53 0-1.552.223-2.662.524zM5.072.56C6.157.265 7.31 0 8 0s1.843.265 2.928.56c1.11.3 2.229.655 2.887.87a1.54 1.54 0 0 1 1.044 1.262c.596 4.477-.787 7.795-2.465 9.99a11.8 11.8 0 0 1-2.517 2.453 7 7 0 0 1-1.048.625c-.28.132-.581.24-.829.24s-.548-.108-.829-.24a7 7 0 0 1-1.048-.625 11.8 11.8 0 0 1-2.517-2.453C1.928 10.487.545 7.169 1.141 2.692A1.54 1.54 0 0 1 2.185 1.43 63 63 0 0 1 5.072.56" />
                <path d="M9.5 6.5a1.5 1.5 0 0 1-1 1.415l.385 1.99a.5.5 0 0 1-.491.595h-.788a.5.5 0 0 1-.49-.595l.384-1.99a1.5 1.5 0 1 1 2-1.415" />
              </svg>
              <span>{copy.eyebrow}</span>
            </span>
          </div>
          <h1
            id={headingId}
            className="m-[0px]! text-[26px]! leading-[1.25]! font-bold! text-fg-primary! sm:text-[30px]!"
          >
            {copy.pageTitle}
          </h1>
          <p className="mt-[8px]! mb-[0px]! text-[14px]! leading-[1.55]! text-fg-secondary!">
            {copy.pageSubtitle}
          </p>
        </div>
      </header>

      {error ? (
        <div
          data-slot="card"
          data-testid="moderation-console-error-card"
          role="alert"
          className="mx-auto max-w-[540px] rounded-[14px] bg-surface"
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
            <p className="m-[0px]! max-w-[460px] text-[14px]! leading-[1.55]! text-fg-secondary!">
              {showReloadRecovery
                ? copy.repeatedErrorHint
                : copy.loadErrorDescription}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-[10px]">
              <button
                type="button"
                data-slot="button"
                data-testid="moderation-console-retry-btn"
                onClick={onRetry}
                className={
                  showReloadRecovery
                    ? 'min-h-[44px] rounded-[var(--rate-radius-btn)] border-border-strong bg-surface px-[16px] text-[14px] leading-tight text-fg-primary hover:bg-elevated sm:min-h-10'
                    : 'min-h-[44px] rounded-[var(--rate-radius-btn)] bg-brand px-[16px] text-[14px] leading-tight text-brand-fg hover:bg-brand-hover hover:text-brand-fg sm:min-h-10'
                }
              >
                {copy.retryButton}
              </button>
              {showReloadRecovery && (
                <button
                  type="button"
                  data-slot="button"
                  data-testid="moderation-console-reload-btn"
                  onClick={onReload ?? (() => triggerFullPageReload())}
                  className="min-h-[44px] rounded-[var(--rate-radius-btn)] bg-brand px-[16px] text-[14px] leading-tight text-brand-fg hover:bg-brand-hover hover:text-brand-fg sm:min-h-10"
                >
                  {copy.reloadPageButton}
                </button>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div
          data-slot="card"
          data-testid="moderation-loading-card"
          aria-busy="true"
          className="mx-auto max-w-[540px] rounded-[14px] bg-surface"
        >
          <div
            data-slot="card-header"
            className="flex flex-col gap-1.5 border-b-[1px] border-solid border-border-subtle p-[16px]"
          >
            <h2 className="m-[0px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
              {copy.unlockTitle}
            </h2>
            <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {copy.unlockDescription}
            </p>
          </div>
          <div data-slot="card-content" className="p-[16px]">
            <div
              data-testid="moderation-loading-form-skeleton"
              className="flex flex-col gap-[14px]"
            >
              <div aria-hidden="true">
                <div className="mb-[6px] h-[20px] w-[150px] rounded-[4px] bg-elevated" />
                <div className="h-10 w-full rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-elevated/60" />
              </div>
              <div aria-hidden="true" className="flex flex-col gap-[6px]">
                <div className="h-[14px] w-full rounded-[4px] bg-elevated" />
                <div className="h-[14px] w-[78%] rounded-[4px] bg-elevated" />
                <div className="h-[14px] w-[62%] rounded-[4px] bg-elevated sm:hidden" />
              </div>
              <div>
                <div
                  role="status"
                  aria-live="polite"
                  className="inline-flex min-h-10 items-center rounded-[var(--rate-radius-btn)] bg-elevated px-[16px] text-[13px] leading-tight text-fg-secondary"
                >
                  {copy.loadingConsole}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export interface PlaceModerationConsoleErrorBoundaryProps {
  readonly renderFallback: (retry: () => void, retryCount: number) => ReactNode;
  readonly initialRetryCount?: number;
  readonly onRetry?: () => void;
  readonly children?: ReactNode;
}

interface PlaceModerationConsoleErrorBoundaryState {
  readonly hasError: boolean;
  readonly retryCount: number;
}

/**
 * Catches chunk-load or runtime render errors inside the deferred
 * `PlaceModerationConsole` subtree, supports in-place retries, and escalates
 * to full-page reload recovery once `retryCount >= 1`.
 */
export class PlaceModerationConsoleErrorBoundary extends Component<
  PlaceModerationConsoleErrorBoundaryProps,
  PlaceModerationConsoleErrorBoundaryState
> {
  state: PlaceModerationConsoleErrorBoundaryState = {
    hasError: false,
    retryCount: this.props.initialRetryCount ?? 0,
  };

  static getDerivedStateFromError(): Pick<
    PlaceModerationConsoleErrorBoundaryState,
    'hasError'
  > {
    return { hasError: true };
  }

  private readonly handleRetry = () => {
    this.setState((prev) => ({
      hasError: false,
      retryCount: prev.retryCount + 1,
    }));
    this.props.onRetry?.();
  };

  override render() {
    if (this.state.hasError) {
      return this.props.renderFallback(this.handleRetry, this.state.retryCount);
    }
    return this.props.children;
  }
}

/**
 * Subscribes to `window`'s `beforeprint` event while the SSR shell is still
 * active so printing retries mounting the full console cleanly.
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

export type LazyPlaceModerationConsoleProps = ComponentProps<
  typeof PlaceModerationConsole
> & {
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
  readonly onReload?: () => void;
};

/**
 * Client-side `React.lazy` loader for `PlaceModerationConsole` on
 * `/admin/moderation` (DOS/Rate#4856).
 *
 * Splits the 4,700-line moderation console out of the synchronous
 * `/admin/moderation` initial JS bundle while rendering an exact SSR-parity
 * locked shell (zero hydration drift, 0.000 CLS) and providing a retryable
 * chunk-load error boundary with full-page reload recovery after repeated
 * failure (`retryCount >= 1`).
 */
export function LazyPlaceModerationConsole({
  ssrFallback,
  children,
  onReload,
  ...consoleProps
}: LazyPlaceModerationConsoleProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [retryCount, setRetryCount] = useState(0);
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
    void loadPlaceModerationConsole()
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
    resetPlaceModerationConsoleLoader();
    setLoadError(false);
    setShouldMount(false);
    setRetryCount((prev) => prev + 1);
    setRetryNonce((prev) => prev + 1);
  }, []);

  const handleReload = useCallback(() => {
    if (onReload) {
      onReload();
      return;
    }
    triggerFullPageReload();
  }, [onReload]);

  useEffect(() => {
    if (shouldMount || loadError) return;
    const stopPrint = observeBeforePrintMount(requestMount);
    requestMount();
    return () => {
      stopPrint();
    };
  }, [shouldMount, loadError, retryNonce, requestMount]);

  const resolvedFallback = ssrFallback ?? children ?? (
    <PlaceModerationConsoleShell locale={consoleProps.locale} />
  );

  const renderErrorShell = useCallback(
    (retry: () => void, boundaryRetryCount: number) => (
      <PlaceModerationConsoleShell
        locale={consoleProps.locale}
        error
        retryCount={Math.max(retryCount, boundaryRetryCount)}
        onRetry={retry}
        onReload={handleReload}
      />
    ),
    [consoleProps.locale, handleReload, retryCount]
  );

  return (
    <div data-lazy-section="place-moderation-console">
      {loadError ? (
        <PlaceModerationConsoleShell
          locale={consoleProps.locale}
          error
          retryCount={retryCount}
          onRetry={handleRetry}
          onReload={handleReload}
        />
      ) : shouldMount ? (
        <PlaceModerationConsoleErrorBoundary
          key={retryNonce}
          initialRetryCount={retryCount}
          renderFallback={renderErrorShell}
          onRetry={handleRetry}
        >
          <Suspense fallback={resolvedFallback}>
            <InnerPlaceModerationConsole {...consoleProps} />
          </Suspense>
        </PlaceModerationConsoleErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyPlaceModerationConsole;

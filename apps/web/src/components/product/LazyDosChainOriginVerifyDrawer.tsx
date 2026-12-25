'use client';

import React, {
  Component,
  Suspense,
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import {
  buildDosChainAttestationUrl,
  buildDosChainTxUrl,
  getDosChainPublicMeta,
  truncateHexMiddle,
  type DosChainOriginVerifyLabels,
  type OriginVerifierTier,
  type ProductAttestationStatus,
  type ProductAttestationSummary,
} from '@/lib/product-origin-verify-meta';
import type DosChainOriginVerifyDrawer from './DosChainOriginVerifyDrawer';

export type { DosChainOriginVerifyLabels };

type DosChainOriginVerifyDrawerModule =
  typeof import('./DosChainOriginVerifyDrawer');

export type DosChainOriginVerifyDrawerLoader =
  () => Promise<DosChainOriginVerifyDrawerModule>;

export interface RetryableOriginVerifyDrawerLoader {
  readonly load: DosChainOriginVerifyDrawerLoader;
  readonly reset: () => void;
  readonly getLazyComponent: () => React.LazyExoticComponent<
    typeof DosChainOriginVerifyDrawer
  >;
}

/**
 * Creates a deduplicated, retryable chunk loader for
 * `DosChainOriginVerifyDrawer` (DOS/Rate#4869).
 *
 * On any transient chunk-load failure (offline, flaky network, or stale hashed
 * chunk 404 after a deployment), clears both the cached promise and
 * `React.lazy` wrapper so the next retry triggers a fresh dynamic import.
 */
export function createRetryableOriginVerifyDrawerLoader(
  importer: DosChainOriginVerifyDrawerLoader
): RetryableOriginVerifyDrawerLoader {
  let inFlightPromise: Promise<DosChainOriginVerifyDrawerModule> | null = null;
  let lazyComponent: React.LazyExoticComponent<
    typeof DosChainOriginVerifyDrawer
  > | null = null;

  const load: DosChainOriginVerifyDrawerLoader = () => {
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

const defaultOriginVerifyDrawerLoader = createRetryableOriginVerifyDrawerLoader(
  () => import('./DosChainOriginVerifyDrawer')
);

let InnerDosChainOriginVerifyDrawer =
  defaultOriginVerifyDrawerLoader.getLazyComponent();

function loadDosChainOriginVerifyDrawer(): Promise<DosChainOriginVerifyDrawerModule> {
  return defaultOriginVerifyDrawerLoader.load().catch((err) => {
    InnerDosChainOriginVerifyDrawer =
      defaultOriginVerifyDrawerLoader.getLazyComponent();
    throw err;
  });
}

function resetDosChainOriginVerifyDrawerLoader(): void {
  defaultOriginVerifyDrawerLoader.reset();
  InnerDosChainOriginVerifyDrawer =
    defaultOriginVerifyDrawerLoader.getLazyComponent();
}

/**
 * Speculatively starts downloading the `DosChainOriginVerifyDrawer` chunk.
 */
export function preloadDosChainOriginVerifyDrawer(): void {
  void loadDosChainOriginVerifyDrawer().catch(() => {
    // Ignore speculative preload errors; click path renders retry recovery UI.
  });
}

export interface ReloadableOriginVerifyWindow {
  readonly location?: {
    readonly reload?: () => void;
  };
}

/**
 * Returns true once an in-place chunk retry has already failed (`retryCount >= 1`),
 * indicating the tab may hold an obsolete asset manifest after a fresh deploy.
 */
export function shouldOfferOriginVerifyFullPageReload(
  retryCount: unknown
): boolean {
  return (
    typeof retryCount === 'number' &&
    Number.isFinite(retryCount) &&
    retryCount >= 1
  );
}

/**
 * Safely triggers a full-page browser reload to recover from stale chunk URLs
 * after a new deployment.
 */
export function triggerOriginVerifyFullPageReload(
  win: ReloadableOriginVerifyWindow | undefined = typeof window !== 'undefined'
    ? window
    : undefined
): boolean {
  const location = win?.location;
  const reload = location?.reload;
  if (!location || typeof reload !== 'function') {
    return false;
  }
  try {
    reload.call(location);
    return true;
  } catch {
    return false;
  }
}

type RecoveryLocale = 'vi' | 'en' | 'cs';

interface OriginVerifyRecoveryCopy {
  readonly staleChunkHint: string;
  readonly reloadPageBtn: string;
}

const RECOVERY_COPY_BY_LOCALE: Readonly<
  Record<RecoveryLocale, OriginVerifyRecoveryCopy>
> = {
  vi: {
    staleChunkHint:
      'Ứng dụng có thể vừa được cập nhật. Hãy tải lại trang để nhận phiên bản mới nhất trước khi xác minh lại.',
    reloadPageBtn: 'Tải lại trang',
  },
  en: {
    staleChunkHint:
      'A newer version of the app may have been deployed. Reload the page to fetch the latest verification bundle.',
    reloadPageBtn: 'Reload page',
  },
  cs: {
    staleChunkHint:
      'Aplikace mohla být právě aktualizována. Obnovte prosím stránku, aby se načetla nejnovější verze ověření.',
    reloadPageBtn: 'Obnovit stránku',
  },
};

export function normalizeRecoveryLocale(
  locale: string | null | undefined
): RecoveryLocale {
  if (typeof locale !== 'string') return 'vi';
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0];
  if (primary === 'en') return 'en';
  if (primary === 'cs') return 'cs';
  return 'vi';
}

function statusBadgeClass(status: ProductAttestationStatus): string {
  switch (status) {
    case 'active':
      return 'rounded-[6px] bg-status-good-bg text-status-good-fg border-status-good-fg/25 max-w-full text-left whitespace-normal';
    case 'regulatory_revoked':
      return 'rounded-[6px] bg-status-bad-bg text-status-bad-fg border-status-bad-fg/25 max-w-full text-left whitespace-normal';
    case 'superseded':
    case 'expired':
      return 'rounded-[6px] bg-status-warn-bg text-status-warn-fg border-status-warn-fg/25 max-w-full text-left whitespace-normal';
    default:
      return 'rounded-[6px] bg-surface text-fg-secondary border-border-strong max-w-full text-left whitespace-normal';
  }
}

function statusBadgeText(
  status: ProductAttestationStatus,
  labels: DosChainOriginVerifyLabels
): string {
  switch (status) {
    case 'active':
      return labels.badgeActive;
    case 'regulatory_revoked':
      return labels.badgeRevoked;
    case 'superseded':
      return labels.badgeSuperseded;
    case 'expired':
      return labels.badgeExpired;
    default:
      return labels.badgeExpired;
  }
}

function tierBadgeText(
  tier: OriginVerifierTier,
  labels: DosChainOriginVerifyLabels
): string {
  switch (tier) {
    case 1:
      return labels.tier1;
    case 2:
      return labels.tier2;
    case 3:
      return labels.tier3;
    default:
      return labels.tier1;
  }
}

function verifyButtonClass(
  isDangerStatus: boolean,
  isWarningStatus: boolean
): string {
  if (isDangerStatus) {
    return 'rounded-[var(--rate-radius-btn)] bg-surface text-fg-primary border-border-strong hover:bg-elevated hover:text-fg-primary px-3.5 text-[13px] leading-tight h-9 min-h-[38px] shrink-0';
  }
  if (isWarningStatus) {
    return 'rounded-[var(--rate-radius-btn)] bg-status-warn-bg text-status-warn-fg border-status-warn-fg/40 hover:bg-status-warn-bg hover:text-status-warn-fg px-3.5 text-[13px] leading-tight h-9 min-h-[38px] shrink-0';
  }
  return 'rounded-[var(--rate-radius-btn)] bg-surface dark:bg-[transparent] text-ink-success border-ink-success hover:bg-status-good-bg hover:text-status-good-fg px-3.5 text-[13px] leading-tight h-9 min-h-[38px] shrink-0';
}

function ShieldIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

export interface DosChainOriginBadgeCardShellProps {
  readonly attestation: ProductAttestationSummary;
  readonly labels: DosChainOriginVerifyLabels;
  readonly compact?: boolean;
  readonly locale?: string | null;
  readonly loading?: boolean;
  readonly loadError?: boolean;
  readonly retryCount?: number;
  readonly onVerifyClick?: () => void;
  readonly onRetry?: () => void;
  readonly onReload?: () => void;
}

/**
 * Exact SSR-stable badge card matching `DosChainOriginVerifyDrawer`'s visible
 * surface (status/chain/tier badges, UID, static explorer links, verify button,
 * and zero-gas hint) with 0.000 CLS and zero drawer/verification JS until the
 * user clicks Verify on-chain.
 */
export function DosChainOriginBadgeCardShell({
  attestation,
  labels,
  compact = false,
  locale,
  loading = false,
  loadError = false,
  retryCount = 0,
  onVerifyClick,
  onRetry,
  onReload,
}: DosChainOriginBadgeCardShellProps) {
  const meta = getDosChainPublicMeta(attestation.chainId);
  const staticAttestationUrl = buildDosChainAttestationUrl(
    attestation.attestationUid,
    meta.network
  );
  const staticTxUrl = buildDosChainTxUrl(attestation.txHash, meta.network);
  const isDangerStatus = attestation.status === 'regulatory_revoked';
  const isWarningStatus =
    attestation.status === 'superseded' || attestation.status === 'expired';
  const containerToneClass = isDangerStatus
    ? 'border-status-bad-fg/35 bg-status-bad-bg/40'
    : isWarningStatus
      ? 'border-status-warn-fg/35 bg-status-warn-bg/40'
      : 'border-border-subtle bg-elevated';

  const showFullPageReload = shouldOfferOriginVerifyFullPageReload(retryCount);
  const recoveryCopy = RECOVERY_COPY_BY_LOCALE[normalizeRecoveryLocale(locale)];

  return (
    <div
      className={`flex flex-col gap-[10px] rounded-[10px] border-[1px] border-solid ${containerToneClass} ${compact ? 'p-[12px]' : 'p-[14px]'}`}
      data-testid="doschain-origin-badge-card"
      data-attestation-status={attestation.status}
      data-chain-id={String(attestation.chainId)}
    >
      <div className="flex flex-wrap items-center justify-between gap-[10px]">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-[6px]">
          <span
            data-slot="badge"
            data-testid="doschain-origin-status-badge"
            className={statusBadgeClass(attestation.status)}
          >
            <ShieldIcon />
            <span>{statusBadgeText(attestation.status, labels)}</span>
          </span>
          <span
            data-slot="badge"
            className="rounded-[6px] bg-surface text-fg-secondary border-border-strong max-w-full text-left whitespace-normal"
          >
            {meta.label} ({meta.chainId})
          </span>
          <span
            data-slot="badge"
            className="rounded-[6px] bg-status-info-bg text-status-info-fg border-status-info-fg/25 max-w-full text-left whitespace-normal"
          >
            {tierBadgeText(attestation.verifierTier, labels)}
          </span>
        </div>

        <button
          data-slot="button"
          type="button"
          className={verifyButtonClass(isDangerStatus, isWarningStatus)}
          onClick={() => {
            if (loading) return;
            onVerifyClick?.();
          }}
          aria-disabled={loading ? 'true' : undefined}
          aria-busy={loading ? 'true' : undefined}
          data-testid="doschain-origin-verify-btn"
        >
          <ShieldIcon />
          <span>{labels.verifyBtn}</span>
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-[12px] gap-y-[4px] text-[12px] leading-[1.45] text-fg-secondary">
        <span className="rate-tabular font-mono">
          UID: {truncateHexMiddle(attestation.attestationUid)}
        </span>
        <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[2px]">
          <a
            href={staticAttestationUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="font-medium text-ink-primary underline underline-offset-2"
          >
            {labels.linkDosChain}
          </a>
          <a
            href={staticTxUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="font-medium text-ink-primary underline underline-offset-2"
          >
            {labels.linkDoscanTx}
          </a>
        </div>
      </div>

      <p className="m-[0px]! text-[11px]! leading-[1.45]! text-fg-secondary!">
        {labels.zeroGasHint}
      </p>

      {loadError && (
        <div
          role="alert"
          data-testid="doschain-origin-load-error"
          className="flex flex-col gap-[8px] rounded-[8px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg p-[10px] text-[12px] leading-[1.45] text-status-warn-fg"
        >
          <div className="font-semibold">{labels.resultUnavailableTitle}</div>
          <p className="m-[0px]! text-[12px]! leading-[1.45]! text-status-warn-fg!">
            {labels.resultUnavailableDesc}
          </p>
          {showFullPageReload && (
            <p
              data-testid="doschain-origin-stale-chunk-hint"
              className="m-[0px]! text-[12px]! leading-[1.45]! text-status-warn-fg!"
            >
              {recoveryCopy.staleChunkHint}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-[8px]">
            <button
              data-slot="button"
              type="button"
              onClick={onRetry ?? onVerifyClick}
              data-testid="doschain-origin-retry-btn"
              className="rounded-[var(--rate-radius-btn)] bg-surface text-fg-primary border-border-strong hover:bg-elevated hover:text-fg-primary px-3.5 text-[13px] leading-tight h-9 min-h-[38px] shrink-0"
            >
              {labels.verifyAgainBtn}
            </button>
            {showFullPageReload && (
              <button
                data-slot="button"
                type="button"
                onClick={
                  onReload ?? (() => triggerOriginVerifyFullPageReload())
                }
                data-testid="doschain-origin-reload-btn"
                className="rounded-[var(--rate-radius-btn)] bg-brand text-brand-fg hover:bg-brand-hover hover:text-brand-fg px-3.5 text-[13px] leading-tight h-9 min-h-[38px] shrink-0"
              >
                {recoveryCopy.reloadPageBtn}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export interface DosChainOriginVerifyErrorBoundaryProps {
  readonly renderFallback: (retry: () => void, retryCount: number) => ReactNode;
  readonly initialRetryCount?: number;
  readonly onRetry?: () => void;
  readonly children?: ReactNode;
}

interface DosChainOriginVerifyErrorBoundaryState {
  readonly hasError: boolean;
  readonly retryCount: number;
}

/**
 * Catches chunk-load or render failures inside the deferred
 * `DosChainOriginVerifyDrawer` subtree, supports in-place retries, and
 * escalates to full-page reload recovery once `retryCount >= 1`.
 */
export class DosChainOriginVerifyErrorBoundary extends Component<
  DosChainOriginVerifyErrorBoundaryProps,
  DosChainOriginVerifyErrorBoundaryState
> {
  state: DosChainOriginVerifyErrorBoundaryState = {
    hasError: false,
    retryCount: this.props.initialRetryCount ?? 0,
  };

  static getDerivedStateFromError(): Pick<
    DosChainOriginVerifyErrorBoundaryState,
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

export type LazyDosChainOriginVerifyDrawerProps = Omit<
  ComponentProps<typeof DosChainOriginVerifyDrawer>,
  'autoOpenOnMount'
> & {
  readonly locale?: string | null;
  readonly onReload?: () => void;
};

/**
 * Click-gated `'use client'` lazy facade for `DosChainOriginVerifyDrawer`
 * (DOS/Rate#4869).
 *
 * Renders the exact SSR-stable badge card (`doschain-origin-badge-card`) with
 * zero static dependency on `product-origin-verify-client.ts` or
 * `@/components/ui/sheet` / `@/components/ui/dialog`. Dynamically imports the
 * heavy verification drawer ONLY when the user clicks
 * `doschain-origin-verify-btn`, then auto-opens and runs fail-closed
 * verification immediately with retry + stale-chunk full-page reload recovery
 * and `AbortController` cleanup.
 */
export function LazyDosChainOriginVerifyDrawer({
  locale,
  onReload,
  ...drawerProps
}: LazyDosChainOriginVerifyDrawerProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [retryCount, setRetryCount] = useState(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  const attestationIdentity = `${drawerProps.attestation.chainId}:${drawerProps.attestation.attestationUid}`;
  const prevAttestationIdentityRef = useRef(attestationIdentity);

  const cancelPendingLoad = useCallback(() => {
    if (loadAbortRef.current) {
      loadAbortRef.current.abort();
      loadAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cancelPendingLoad();
    };
  }, [cancelPendingLoad]);

  useEffect(() => {
    if (prevAttestationIdentityRef.current === attestationIdentity) return;
    prevAttestationIdentityRef.current = attestationIdentity;
    if (!shouldMount) {
      cancelPendingLoad();
      setLoading(false);
      setLoadError(false);
    }
  }, [attestationIdentity, cancelPendingLoad, shouldMount]);

  const startChunkLoad = useCallback(
    (isRetry: boolean) => {
      cancelPendingLoad();
      if (isRetry) {
        resetDosChainOriginVerifyDrawerLoader();
        setShouldMount(false);
        setRetryCount((prev) => prev + 1);
        setRetryNonce((prev) => prev + 1);
      }

      const controller = new AbortController();
      loadAbortRef.current = controller;
      setLoadError(false);
      setLoading(true);

      void loadDosChainOriginVerifyDrawer()
        .then(() => {
          if (!isMountedRef.current || controller.signal.aborted) return;
          if (loadAbortRef.current === controller) {
            loadAbortRef.current = null;
          }
          startTransition(() => {
            setLoading(false);
            setLoadError(false);
            setShouldMount(true);
          });
        })
        .catch(() => {
          if (!isMountedRef.current || controller.signal.aborted) return;
          if (loadAbortRef.current === controller) {
            loadAbortRef.current = null;
          }
          setLoading(false);
          setShouldMount(false);
          setLoadError(true);
        });
    },
    [cancelPendingLoad]
  );

  const handleVerifyClick = useCallback(() => {
    startChunkLoad(loadError);
  }, [loadError, startChunkLoad]);

  const handleRetry = useCallback(() => {
    startChunkLoad(true);
  }, [startChunkLoad]);

  const handleReload = useCallback(() => {
    if (onReload) {
      onReload();
      return;
    }
    triggerOriginVerifyFullPageReload();
  }, [onReload]);

  const renderBoundaryFallback = useCallback(
    (boundaryRetry: () => void, boundaryRetryCount: number) => {
      const retryFromBoundary = () => {
        boundaryRetry();
        handleRetry();
      };
      return (
        <DosChainOriginBadgeCardShell
          attestation={drawerProps.attestation}
          labels={drawerProps.labels}
          compact={drawerProps.compact}
          locale={locale}
          loading={false}
          loadError
          retryCount={Math.max(retryCount, boundaryRetryCount)}
          onVerifyClick={retryFromBoundary}
          onRetry={retryFromBoundary}
          onReload={handleReload}
        />
      );
    },
    [
      drawerProps.attestation,
      drawerProps.labels,
      drawerProps.compact,
      locale,
      retryCount,
      handleRetry,
      handleReload,
    ]
  );

  if (shouldMount && !loadError) {
    return (
      <DosChainOriginVerifyErrorBoundary
        key={retryNonce}
        initialRetryCount={retryCount}
        renderFallback={renderBoundaryFallback}
      >
        <Suspense
          fallback={
            <DosChainOriginBadgeCardShell
              attestation={drawerProps.attestation}
              labels={drawerProps.labels}
              compact={drawerProps.compact}
              locale={locale}
              loading
              onReload={handleReload}
            />
          }
        >
          <InnerDosChainOriginVerifyDrawer {...drawerProps} autoOpenOnMount />
        </Suspense>
      </DosChainOriginVerifyErrorBoundary>
    );
  }

  return (
    <DosChainOriginBadgeCardShell
      attestation={drawerProps.attestation}
      labels={drawerProps.labels}
      compact={drawerProps.compact}
      locale={locale}
      loading={!loadError && loading}
      loadError={loadError}
      retryCount={retryCount}
      onVerifyClick={loadError ? handleRetry : handleVerifyClick}
      onRetry={handleRetry}
      onReload={handleReload}
    />
  );
}

export default LazyDosChainOriginVerifyDrawer;

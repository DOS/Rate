'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetBody,
  SheetClose,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  buildDosChainAttestationUrl,
  buildDosChainTxUrl,
  buildOriginEvidencePath,
  buildUnavailableOriginProofResult,
  getDosChainConfig,
  refreshAttestationSummaryFromOriginLookup,
  truncateHexMiddle,
  verifyOriginProofClient,
  type DosChainOriginVerifyLabels,
  type OriginProofVerificationResult,
  type OriginVerifierTier,
  type ProductAttestationStatus,
  type ProductAttestationSummary,
} from '@/lib/product-origin-verify-client';

export type { DosChainOriginVerifyLabels };

export interface DosChainOriginVerifyDrawerProps {
  readonly attestation: ProductAttestationSummary;
  readonly expectedMasterProductId?: string | null;
  readonly expectedGtin?: string | null;
  readonly expectedGtins?: readonly string[] | null;
  readonly labels: DosChainOriginVerifyLabels;
  readonly compact?: boolean;
  readonly autoOpenOnMount?: boolean;
}

function statusBadgeVariant(
  status: ProductAttestationStatus
): BadgeProps['variant'] {
  switch (status) {
    case 'active':
      return 'success';
    case 'regulatory_revoked':
      return 'danger';
    case 'superseded':
    case 'expired':
      return 'warning';
    default:
      return 'secondary';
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

function bannerStyleForStatus(result: OriginProofVerificationResult): string {
  if (result.status === 'verified') {
    return 'border-status-good-fg/30 bg-status-good-bg text-status-good-fg';
  }
  if (result.status === 'revoked' || result.status === 'mismatch') {
    return 'border-status-bad-fg/30 bg-status-bad-bg text-status-bad-fg';
  }
  return 'border-status-warn-fg/30 bg-status-warn-bg text-status-warn-fg';
}

export function resolveDosChainVerifyResultCopy(
  result: OriginProofVerificationResult,
  labels: DosChainOriginVerifyLabels
): { title: string; description: string } {
  if (result.status === 'verified') {
    return {
      title: labels.resultVerifiedTitle,
      description: labels.resultVerifiedDesc,
    };
  }
  if (result.status === 'revoked') {
    if (result.reason === 'DB_SUPERSEDED') {
      return {
        title: labels.resultSupersededTitle,
        description: labels.resultSupersededDesc,
      };
    }
    return {
      title: labels.resultRevokedTitle,
      description: labels.resultRevokedDesc,
    };
  }
  if (result.status === 'expired') {
    return {
      title: labels.resultExpiredTitle,
      description: labels.resultExpiredDesc,
    };
  }
  if (result.status === 'mismatch') {
    return {
      title: labels.resultMismatchTitle,
      description: labels.resultMismatchDesc,
    };
  }
  if (result.reason === 'REFRESH_RATE_LIMITED') {
    return {
      title: labels.resultRateLimitedTitle,
      description: labels.resultRateLimitedDesc,
    };
  }
  return {
    title: labels.resultUnavailableTitle,
    description: labels.resultUnavailableDesc,
  };
}

/**
 * Coordinates live DB revocation refresh and fail-closed on-chain verification
 * for `DosChainOriginVerifyDrawer` (DOS/Rate#4374, DOS/Rate#4395).
 *
 * When `?fresh=1` returns HTTP 429 (`refreshThrottled: true`), fails closed to
 * `unavailable` (`REFRESH_RATE_LIMITED`) instead of verifying a potentially
 * stale ISR-cached `active` summary.
 */
export async function verifyDosChainOriginWithRefresh(params: {
  readonly currentSummary: ProductAttestationSummary;
  readonly expectedMasterProductId?: string | null;
  readonly expectedGtin?: string | null;
  readonly expectedGtins?: readonly string[] | null;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly subtleImpl?: Pick<SubtleCrypto, 'digest'>;
  readonly nowMs?: number;
  readonly onSummaryRefreshed?: (summary: ProductAttestationSummary) => void;
}): Promise<OriginProofVerificationResult | null> {
  const {
    currentSummary,
    expectedMasterProductId,
    expectedGtin,
    expectedGtins,
    signal,
    fetchImpl,
    subtleImpl,
    nowMs,
    onSummaryRefreshed,
  } = params;

  const refreshed = await refreshAttestationSummaryFromOriginLookup({
    currentSummary,
    expectedMasterProductId,
    expectedGtin,
    expectedGtins,
    signal,
    fetchImpl,
    nowMs,
  });
  if (signal?.aborted) return null;

  if (refreshed.refreshThrottled) {
    return buildUnavailableOriginProofResult(
      currentSummary,
      'REFRESH_RATE_LIMITED'
    );
  }

  const activeSummary = refreshed.summary;
  if (refreshed.refreshed) {
    onSummaryRefreshed?.(activeSummary);
  }

  const outcome = await verifyOriginProofClient({
    summary: activeSummary,
    expectedMasterProductId,
    expectedGtin,
    expectedGtins,
    signal,
    fetchImpl,
    subtleImpl,
    nowMs,
  });
  if (signal?.aborted) return null;
  return outcome;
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

function CloseIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function normalizeExpectedGtinKeyToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const compact = trimmed.replace(/[\s-]+/g, '');
  if (/^\d+$/.test(compact)) {
    return compact;
  }
  return trimmed;
}

/**
 * Builds a deterministic prop-change key for `DosChainOriginVerifyDrawer` so
 * client-side navigation or prop updates on single- and multi-GTIN PDPs always
 * reset stale verification state without spurious resets from fresh array
 * references holding the same GTIN set (DOS/Rate#4390).
 */
export function buildDosChainAttestationPropKey(params: {
  readonly attestation: ProductAttestationSummary;
  readonly expectedMasterProductId?: string | null;
  readonly expectedGtin?: string | null;
  readonly expectedGtins?: readonly string[] | null;
}): string {
  const { attestation, expectedMasterProductId, expectedGtin, expectedGtins } =
    params;

  const normalizedExpectedGtin =
    normalizeExpectedGtinKeyToken(expectedGtin) ?? '';
  const normalizedExpectedGtins = Array.isArray(expectedGtins)
    ? Array.from(
        new Set(
          expectedGtins
            .map((entry) => normalizeExpectedGtinKeyToken(entry))
            .filter((entry): entry is string => entry !== null)
        )
      ).sort()
    : [];

  return JSON.stringify([
    attestation.attestationUid,
    attestation.chainId,
    attestation.schemaUid,
    attestation.status,
    attestation.revokedAt ?? '',
    attestation.revocationReason ?? '',
    attestation.supersededByUid ?? '',
    attestation.evidenceBundleHash,
    attestation.txHash,
    attestation.verifierTier,
    attestation.activeCertCount,
    attestation.expiresAt ?? '',
    typeof expectedMasterProductId === 'string'
      ? expectedMasterProductId.trim().toLowerCase()
      : '',
    normalizedExpectedGtin,
    normalizedExpectedGtins,
  ]);
}

/**
 * Consumer-facing 1-click DOS Chain verification badge and fail-closed proof
 * drawer (DOS/Rate#4365).
 *
 * Rendered ONLY when `rate.product_attestations` returns a non-null summary.
 * Zero wallets, zero gas, zero PII, browser-side Web Crypto SHA-256 verification.
 */
export default function DosChainOriginVerifyDrawer({
  attestation,
  expectedMasterProductId,
  expectedGtin,
  expectedGtins,
  labels,
  compact = false,
  autoOpenOnMount = false,
}: DosChainOriginVerifyDrawerProps) {
  const [open, setOpen] = useState(Boolean(autoOpenOnMount));
  const [verifying, setVerifying] = useState(false);
  const [liveAttestation, setLiveAttestation] =
    useState<ProductAttestationSummary>(attestation);
  const [result, setResult] = useState<OriginProofVerificationResult | null>(
    null
  );
  const abortRef = useRef<AbortController | null>(null);
  const liveAttestationRef = useRef<ProductAttestationSummary>(attestation);
  const verifyButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusOnFirstCloseRef = useRef(Boolean(autoOpenOnMount));

  const cancelInFlight = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  const attestationPropKey = buildDosChainAttestationPropKey({
    attestation,
    expectedMasterProductId,
    expectedGtin,
    expectedGtins,
  });
  const prevAttestationPropKeyRef = useRef(attestationPropKey);

  useEffect(() => {
    liveAttestationRef.current = liveAttestation;
  }, [liveAttestation]);

  useEffect(() => {
    if (prevAttestationPropKeyRef.current === attestationPropKey) {
      return;
    }
    prevAttestationPropKeyRef.current = attestationPropKey;
    cancelInFlight();
    setVerifying(false);
    liveAttestationRef.current = attestation;
    setLiveAttestation(attestation);
    setResult(null);
  }, [attestation, attestationPropKey, cancelInFlight]);

  const cfg = getDosChainConfig(liveAttestation.chainId);
  const staticAttestationUrl = buildDosChainAttestationUrl(
    liveAttestation.attestationUid,
    cfg.network
  );
  const staticTxUrl = buildDosChainTxUrl(liveAttestation.txHash, cfg.network);
  const staticEvidenceUrl = buildOriginEvidencePath(
    liveAttestation.attestationUid,
    cfg.network
  );
  const supersededByUrl = liveAttestation.supersededByUid
    ? buildDosChainAttestationUrl(liveAttestation.supersededByUid, cfg.network)
    : null;

  useEffect(() => {
    return () => {
      cancelInFlight();
    };
  }, [cancelInFlight]);

  const runVerification = useCallback(async () => {
    cancelInFlight();
    const controller = new AbortController();
    abortRef.current = controller;
    setVerifying(true);
    setResult(null);

    let activeSummary = liveAttestationRef.current;

    try {
      const outcome = await verifyDosChainOriginWithRefresh({
        currentSummary: activeSummary,
        expectedMasterProductId,
        expectedGtin,
        expectedGtins,
        signal: controller.signal,
        onSummaryRefreshed: (nextSummary) => {
          activeSummary = nextSummary;
          liveAttestationRef.current = nextSummary;
          setLiveAttestation(nextSummary);
        },
      });
      if (controller.signal.aborted || !outcome) return;
      setResult(outcome);
    } catch {
      if (controller.signal.aborted) return;
      setResult(buildUnavailableOriginProofResult(activeSummary));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setVerifying(false);
      }
    }
  }, [expectedMasterProductId, expectedGtin, expectedGtins, cancelInFlight]);

  const runVerificationRef = useRef(runVerification);
  useEffect(() => {
    runVerificationRef.current = runVerification;
  }, [runVerification]);

  useEffect(() => {
    if (!autoOpenOnMount) return;
    setOpen(true);
    void runVerificationRef.current();
    return () => {
      cancelInFlight();
    };
  }, [autoOpenOnMount, cancelInFlight]);

  const handleOpenAndVerify = useCallback(() => {
    setOpen(true);
    void runVerification();
  }, [runVerification]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      if (!nextOpen) {
        cancelInFlight();
        setVerifying(false);
        if (restoreFocusOnFirstCloseRef.current) {
          restoreFocusOnFirstCloseRef.current = false;
          queueMicrotask(() => {
            try {
              verifyButtonRef.current?.focus();
            } catch {
              // Ignore focus errors in restricted environments.
            }
          });
        }
      }
    },
    [cancelInFlight]
  );

  const isDangerStatus = liveAttestation.status === 'regulatory_revoked';
  const isWarningStatus =
    liveAttestation.status === 'superseded' ||
    liveAttestation.status === 'expired';
  const containerToneClass = isDangerStatus
    ? 'border-status-bad-fg/35 bg-status-bad-bg/40'
    : isWarningStatus
      ? 'border-status-warn-fg/35 bg-status-warn-bg/40'
      : 'border-border-subtle bg-elevated';

  const resultCopy = result
    ? resolveDosChainVerifyResultCopy(result, labels)
    : null;

  return (
    <div
      className={`flex flex-col gap-[10px] rounded-[10px] border-[1px] border-solid ${containerToneClass} ${compact ? 'p-[12px]' : 'p-[14px]'}`}
      data-testid="doschain-origin-badge-card"
      data-attestation-status={liveAttestation.status}
      data-chain-id={String(liveAttestation.chainId)}
    >
      <div className="flex flex-wrap items-center justify-between gap-[10px]">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-[6px]">
          <Badge
            variant={statusBadgeVariant(liveAttestation.status)}
            className="max-w-full text-left whitespace-normal"
            data-testid="doschain-origin-status-badge"
          >
            <ShieldIcon />
            <span>{statusBadgeText(liveAttestation.status, labels)}</span>
          </Badge>
          <Badge
            variant="secondary"
            className="max-w-full text-left whitespace-normal"
          >
            {cfg.label} ({cfg.chainId})
          </Badge>
          <Badge
            variant="info"
            className="max-w-full text-left whitespace-normal"
          >
            {tierBadgeText(liveAttestation.verifierTier, labels)}
          </Badge>
        </div>

        <Button
          ref={verifyButtonRef}
          type="button"
          variant={
            isDangerStatus
              ? 'outline'
              : isWarningStatus
                ? 'warning'
                : 'outline-success'
          }
          size="sm"
          onClick={handleOpenAndVerify}
          data-testid="doschain-origin-verify-btn"
          className="min-h-[38px] shrink-0"
        >
          <ShieldIcon />
          <span>{labels.verifyBtn}</span>
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-[12px] gap-y-[4px] text-[12px] leading-[1.45] text-fg-secondary">
        <span className="rate-tabular font-mono">
          UID: {truncateHexMiddle(liveAttestation.attestationUid)}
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

      <Sheet
        open={open}
        onOpenChange={handleOpenChange}
        side="right"
        aria-label={labels.drawerTitle}
        data-testid="doschain-origin-verify-sheet"
      >
        <SheetHeader>
          <div className="flex items-start justify-between gap-[12px]">
            <div className="min-w-0 flex-1">
              <SheetTitle>{labels.drawerTitle}</SheetTitle>
              <SheetDescription>{labels.drawerSubtitle}</SheetDescription>
            </div>
            <SheetClose aria-label={labels.closeBtn}>
              <CloseIcon />
            </SheetClose>
          </div>
        </SheetHeader>

        <SheetBody>
          <div className="flex flex-col gap-[14px]">
            {verifying && (
              <div
                className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] text-[13px] leading-[1.5] text-fg-secondary"
                data-testid="doschain-verify-loading"
              >
                {labels.verifying}
              </div>
            )}

            {!verifying && result && resultCopy && (
              <div
                className={`rounded-[10px] border-[1px] border-solid p-[14px] ${bannerStyleForStatus(result)}`}
                data-testid="doschain-verify-result"
                data-verify-status={result.status}
                data-verify-reason={result.reason ?? 'NONE'}
              >
                <div className="text-[14px] font-bold">{resultCopy.title}</div>
                <p className="mt-[4px]! mb-[0px]! text-[13px]! leading-[1.5]!">
                  {resultCopy.description}
                </p>
              </div>
            )}

            <dl className="m-[0px] grid grid-cols-1 gap-[10px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] text-[12px] leading-[1.5]">
              <div className="flex flex-col gap-[2px]">
                <dt className="font-medium text-fg-secondary">
                  {labels.fieldNetwork}
                </dt>
                <dd className="m-[0px] font-semibold text-fg-primary">
                  {cfg.label} (Chain ID {cfg.chainId})
                </dd>
              </div>

              <div className="flex flex-col gap-[2px]">
                <dt className="font-medium text-fg-secondary">
                  {labels.fieldUid}
                </dt>
                <dd className="rate-tabular m-[0px] break-all font-mono text-fg-primary">
                  {liveAttestation.attestationUid}
                </dd>
              </div>

              {result?.computedSha256 && (
                <div className="flex flex-col gap-[2px]">
                  <dt className="font-medium text-fg-secondary">
                    {labels.fieldLocalSha256}
                  </dt>
                  <dd
                    className="rate-tabular m-[0px] break-all font-mono text-fg-primary"
                    data-testid="doschain-verify-local-sha256"
                  >
                    {result.computedSha256}
                  </dd>
                </div>
              )}

              <div className="flex flex-col gap-[2px]">
                <dt className="font-medium text-fg-secondary">
                  {labels.fieldOnChainHash}
                </dt>
                <dd
                  className="rate-tabular m-[0px] break-all font-mono text-fg-primary"
                  data-testid="doschain-verify-onchain-hash"
                >
                  {result?.onChainCertBundleHash ??
                    liveAttestation.evidenceBundleHash}
                </dd>
              </div>

              {result?.attester && (
                <div className="flex flex-col gap-[2px]">
                  <dt className="font-medium text-fg-secondary">
                    {labels.fieldAttester}
                  </dt>
                  <dd className="rate-tabular m-[0px] break-all font-mono text-fg-primary">
                    {result.attester}
                  </dd>
                </div>
              )}

              <div className="flex flex-col gap-[2px]">
                <dt className="font-medium text-fg-secondary">
                  {labels.fieldSchemaUid}
                </dt>
                <dd className="rate-tabular m-[0px] break-all font-mono text-fg-primary">
                  {result?.schemaUid ?? liveAttestation.schemaUid}
                </dd>
              </div>

              {result?.gtin14 && (
                <div className="flex flex-col gap-[2px]">
                  <dt className="font-medium text-fg-secondary">
                    {labels.fieldGtin14}
                  </dt>
                  <dd className="rate-tabular m-[0px] font-mono font-semibold text-fg-primary">
                    {result.gtin14}
                  </dd>
                </div>
              )}

              {result?.originCountry && (
                <div className="flex flex-col gap-[2px]">
                  <dt className="font-medium text-fg-secondary">
                    {labels.fieldOriginCountry}
                  </dt>
                  <dd className="m-[0px] font-semibold text-fg-primary">
                    {result.originCountry}
                  </dd>
                </div>
              )}

              <div className="flex flex-col gap-[2px]">
                <dt className="font-medium text-fg-secondary">
                  {labels.fieldCertCount}
                </dt>
                <dd className="rate-tabular m-[0px] font-semibold text-fg-primary">
                  {result?.activeCertCount ?? liveAttestation.activeCertCount}
                </dd>
              </div>

              {(result?.expirationTime ?? liveAttestation.expiresAt) && (
                <div className="flex flex-col gap-[2px]">
                  <dt className="font-medium text-fg-secondary">
                    {labels.fieldExpiresAt}
                  </dt>
                  <dd className="rate-tabular m-[0px] font-mono text-fg-primary">
                    {result?.expirationTime ?? liveAttestation.expiresAt}
                  </dd>
                </div>
              )}

              {(result?.revocationTime ?? liveAttestation.revokedAt) && (
                <div className="flex flex-col gap-[2px]">
                  <dt className="font-medium text-fg-secondary">
                    {labels.fieldRevokedAt}
                  </dt>
                  <dd className="rate-tabular m-[0px] font-mono text-status-bad-fg">
                    {result?.revocationTime ?? liveAttestation.revokedAt}
                  </dd>
                </div>
              )}

              {liveAttestation.supersededByUid && supersededByUrl && (
                <div className="flex flex-col gap-[2px]">
                  <dt className="font-medium text-fg-secondary">
                    {labels.fieldSupersededBy}
                  </dt>
                  <dd className="rate-tabular m-[0px] break-all font-mono">
                    <a
                      href={supersededByUrl}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="text-ink-primary underline underline-offset-2"
                    >
                      {liveAttestation.supersededByUid}
                    </a>
                  </dd>
                </div>
              )}

              {result?.reason && (
                <div className="flex flex-col gap-[2px]">
                  <dt className="font-medium text-fg-secondary">
                    {labels.fieldFailureCode}
                  </dt>
                  <dd className="m-[0px] font-mono font-semibold text-fg-primary">
                    {result.reason}
                  </dd>
                </div>
              )}
            </dl>

            <div className="flex flex-col gap-[8px]">
              <a
                href={result?.attestationUrl ?? staticAttestationUrl}
                target="_blank"
                rel="noopener noreferrer nofollow"
                data-testid="doschain-attestation-link"
                className="inline-flex min-h-[38px] items-center justify-between rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[12px] py-[8px] text-[13px] font-medium text-ink-primary underline underline-offset-2 hover:bg-elevated"
              >
                <span>{labels.linkDosChain}</span>
                <span aria-hidden="true">-&gt;</span>
              </a>
              <a
                href={result?.txUrl ?? staticTxUrl}
                target="_blank"
                rel="noopener noreferrer nofollow"
                data-testid="doschain-tx-link"
                className="inline-flex min-h-[38px] items-center justify-between rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[12px] py-[8px] text-[13px] font-medium text-ink-primary underline underline-offset-2 hover:bg-elevated"
              >
                <span>{labels.linkDoscanTx}</span>
                <span aria-hidden="true">-&gt;</span>
              </a>
              <a
                href={result?.evidenceUrl ?? staticEvidenceUrl}
                target="_blank"
                rel="noopener noreferrer nofollow"
                data-testid="doschain-evidence-link"
                className="inline-flex min-h-[38px] items-center justify-between rounded-[8px] border-[1px] border-solid border-border-strong bg-surface px-[12px] py-[8px] text-[13px] font-medium text-ink-primary underline underline-offset-2 hover:bg-elevated"
              >
                <span>{labels.linkEvidenceJson}</span>
                <span aria-hidden="true">-&gt;</span>
              </a>
            </div>

            <p className="m-[0px]! text-[12px]! leading-[1.5]! text-fg-secondary!">
              {labels.honestyNote}
            </p>
          </div>
        </SheetBody>

        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void runVerification()}
            disabled={verifying}
            data-testid="doschain-verify-retry-btn"
          >
            {labels.verifyAgainBtn}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => handleOpenChange(false)}
          >
            {labels.closeBtn}
          </Button>
        </SheetFooter>
      </Sheet>
    </div>
  );
}

'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { InspectIcon } from '@/components/inspect/InspectIcon';
import OriginCatalogMatchCard from '@/components/inspect/OriginCatalogMatchCard';
import {
  extractCatalogLookupGtin,
  fetchOriginCatalogLookup,
  parseStandaloneGtin14,
  type OriginCatalogLookupOutcome,
} from '@/components/inspect/origin-catalog-lookup';
import {
  OFFICIAL_BRAND_WARRANTY_PORTALS,
  VIETNAM_REGULATORY_PORTALS,
  VIETNAM_SUBLABEL_CHECKLIST,
  verifyOriginCode,
  type OriginVerificationResult,
  type QrTextSubtype,
} from '@/lib/origin-code-verify';
import {
  parseGs1DigitalLink,
  sanitizeOriginQrUrl,
  type Gs1DateInfo,
  type Gs1GtinFormat,
} from '@/lib/origin-gs1-digital-link';
import {
  ORIGIN_IMAGE_ACCEPT_ATTR,
  decodeOriginImageFile,
  getOriginImageDecodeErrorKey,
  type OriginImageDecodeError,
} from '@/lib/origin-image-decode';
import {
  clearOriginHistory,
  readOriginHistory,
  recordOriginHistory,
  type OriginHistoryEntry,
} from '@/lib/origin-history';

export interface OriginCodeVerifierPanelProps {
  readonly verification: OriginVerificationResult | null;
  readonly locale: string;
  readonly onInspectUrl: (queryOrUrl: string) => void;
}

function barcodeKindLabel(kind: Gs1GtinFormat): string {
  if (kind === 'ean13') return 'EAN-13 (GTIN-13)';
  if (kind === 'ean8') return 'EAN-8 (GTIN-8)';
  if (kind === 'upca') return 'UPC-A (GTIN-12)';
  return 'GTIN-14';
}

function formatGs1DateDisplay(date: Gs1DateInfo, isVi: boolean): string {
  if (!date.valid || date.year === null || date.month === null) {
    return date.raw;
  }
  const mm = String(date.month).padStart(2, '0');
  if (date.monthOnly || date.day === null) {
    return isVi ? `${mm}/${date.year}` : `${date.year}-${mm}`;
  }
  const dd = String(date.day).padStart(2, '0');
  return isVi ? `${dd}/${mm}/${date.year}` : `${date.year}-${mm}-${dd}`;
}

type ImageUploadStatus =
  | { readonly kind: 'success' }
  | { readonly kind: 'error'; readonly reason: OriginImageDecodeError };

function qrSubtypeTranslationKey(subtype: QrTextSubtype): string {
  switch (subtype) {
    case 'wifi':
      return 'originQrTextSubtypeWifi';
    case 'vcard':
      return 'originQrTextSubtypeVcard';
    case 'email':
      return 'originQrTextSubtypeEmail';
    case 'phone':
      return 'originQrTextSubtypePhone';
    case 'geo':
      return 'originQrTextSubtypeGeo';
    default:
      return 'originQrTextSubtypePlain';
  }
}

export default function OriginCodeVerifierPanel({
  verification,
  locale,
  onInspectUrl,
}: OriginCodeVerifierPanelProps) {
  const t = useTranslations('inspect');
  const isVi = locale.toLowerCase().startsWith('vi');

  const [catalogLookup, setCatalogLookup] =
    useState<OriginCatalogLookupOutcome>({ status: 'idle' });
  const [quickSearchName, setQuickSearchName] = useState('');
  // `verification` is held in React state by the parent workspace (referentially
  // stable across unrelated re-renders, new object identity on each explicit
  // Verify/Clear). Keying `localOverride` on `verification` identity ensures
  // re-submitting the same code A after an image/history override resets back to A.
  const [localOverride, setLocalOverride] = useState<{
    readonly baseProp: OriginVerificationResult | null;
    readonly source: 'image' | 'history';
    readonly result: OriginVerificationResult;
  } | null>(null);
  const [historyEntries, setHistoryEntries] = useState<
    readonly OriginHistoryEntry[]
  >([]);
  const [imageDecoding, setImageDecoding] = useState(false);
  const [imageStatus, setImageStatus] = useState<ImageUploadStatus | null>(
    null
  );
  const [isDragActive, setIsDragActive] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const imageDecodeSeqRef = useRef(0);
  const latestVerificationRef = useRef(verification);

  const isLocalOverrideActive =
    localOverride !== null && localOverride.baseProp === verification;
  const activeVerification = isLocalOverrideActive
    ? localOverride.result
    : verification;
  const activeSource = isLocalOverrideActive ? localOverride.source : 'prop';

  const gs1DigitalLink = useMemo(
    () =>
      activeVerification?.kind === 'qr_url'
        ? parseGs1DigitalLink(activeVerification.normalizedUrl)
        : null,
    [activeVerification]
  );

  const sanitizedQrUrl = useMemo(
    () =>
      activeVerification?.kind === 'qr_url'
        ? sanitizeOriginQrUrl(activeVerification.normalizedUrl)
        : null,
    [activeVerification]
  );

  const standaloneGtin14 = useMemo(
    () =>
      activeVerification?.kind === 'qr_text' &&
      activeVerification.subtype === 'plain_text'
        ? parseStandaloneGtin14(activeVerification.rawInput)
        : null,
    [activeVerification]
  );

  const catalogLookupGtin = useMemo(
    () => extractCatalogLookupGtin(activeVerification, gs1DigitalLink),
    [activeVerification, gs1DigitalLink]
  );

  useEffect(() => {
    setHistoryEntries(readOriginHistory());
    return () => {
      imageDecodeSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    latestVerificationRef.current = verification;
    imageDecodeSeqRef.current += 1;
    setImageDecoding(false);
    setImageStatus(null);
    setLocalOverride(null);
  }, [verification]);

  useEffect(() => {
    if (!activeVerification || activeSource === 'history') return;
    setHistoryEntries(recordOriginHistory(activeVerification));
  }, [activeVerification, activeSource]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;

    if (!catalogLookupGtin) {
      setCatalogLookup({ status: 'idle' });
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    let active = true;

    const loadLookup = async () => {
      setCatalogLookup({ status: 'loading', gtin: catalogLookupGtin });
      const outcome = await fetchOriginCatalogLookup(catalogLookupGtin, {
        signal: controller.signal,
      });
      if (!active || controller.signal.aborted || outcome === null) {
        return;
      }
      setCatalogLookup(outcome);
    };

    void loadLookup();

    return () => {
      active = false;
      controller.abort();
    };
  }, [catalogLookupGtin]);

  const handleQuickNameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = quickSearchName.trim();
    if (!trimmed) return;
    onInspectUrl(trimmed);
  };

  const handleImageFile = async (file: File | null | undefined) => {
    if (!file) return;
    const seq = ++imageDecodeSeqRef.current;
    setImageDecoding(true);
    setImageStatus(null);

    const decoded = await decodeOriginImageFile(file);
    if (imageDecodeSeqRef.current !== seq) return;
    setImageDecoding(false);

    if (!decoded.ok) {
      setImageStatus({ kind: 'error', reason: decoded.reason });
      return;
    }

    const verified = verifyOriginCode(decoded.rawValue);
    if (!verified) {
      setImageStatus({ kind: 'error', reason: 'no_code_found' });
      return;
    }

    setLocalOverride({
      baseProp: latestVerificationRef.current,
      source: 'image',
      result: verified,
    });
    setImageStatus({ kind: 'success' });
  };

  const handleImageInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    void handleImageFile(file);
  };

  const handleDropZoneDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!isDragActive) setIsDragActive(true);
  };

  const handleDropZoneDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDragActive(false);
    }
  };

  const handleDropZoneDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragActive(false);
    const file = e.dataTransfer?.files?.[0];
    void handleImageFile(file);
  };

  const handleSelectHistoryEntry = (entry: OriginHistoryEntry) => {
    const verified = verifyOriginCode(entry.code);
    if (!verified) return;
    imageDecodeSeqRef.current += 1;
    setImageDecoding(false);
    setLocalOverride({
      baseProp: latestVerificationRef.current,
      source: 'history',
      result: verified,
    });
    setImageStatus(null);
  };

  const handleClearHistory = () => {
    clearOriginHistory();
    setHistoryEntries([]);
  };

  const renderCatalogCrossCheck = () => (
    <OriginCatalogMatchCard
      outcome={catalogLookup}
      locale={locale}
      quickSearchName={quickSearchName}
      onQuickSearchNameChange={setQuickSearchName}
      onQuickSearchSubmit={handleQuickNameSubmit}
    />
  );

  return (
    <div
      className="flex flex-col gap-[24px]"
      data-testid="origin-verification-panel"
    >
      {/* Client-side barcode/QR image upload dropzone + local verification history */}
      <Card
        className={`p-[16px] shadow-xs transition-colors sm:p-[20px] ${
          isDragActive
            ? 'border-ink-primary bg-brand-bg/30'
            : 'border-border-subtle bg-surface'
        }`}
        data-testid="origin-image-upload-card"
        onDragOver={handleDropZoneDragOver}
        onDragLeave={handleDropZoneDragLeave}
        onDrop={handleDropZoneDrop}
      >
        <div className="flex flex-col gap-[12px] sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h2 className="m-[0px]! text-[15px]! leading-[1.35]! font-bold! text-fg-primary!">
              {t('originImageUploadTitle')}
            </h2>
            <p className="mt-[4px]! mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {t('originImageUploadDesc')}
            </p>
          </div>
          <div className="shrink-0">
            <input
              ref={imageInputRef}
              type="file"
              accept={ORIGIN_IMAGE_ACCEPT_ATTR}
              className="sr-only"
              data-testid="origin-image-file-input"
              aria-label={t('originImageUploadBtn')}
              onChange={handleImageInputChange}
            />
            <Button
              type="button"
              variant="outline-primary"
              size="sm"
              disabled={imageDecoding}
              className="min-h-[44px] w-full sm:min-h-9 sm:w-auto"
              data-testid="origin-image-upload-btn"
              onClick={() => imageInputRef.current?.click()}
            >
              <InspectIcon name="search" aria-hidden="true" />
              <span>
                {imageDecoding
                  ? t('originImageDecoding')
                  : t('originImageUploadBtn')}
              </span>
            </Button>
          </div>
        </div>

        {imageStatus && (
          <div
            role={imageStatus.kind === 'error' ? 'alert' : 'status'}
            className={`mt-[12px] rounded-[10px] border-[1px] border-solid p-[12px] text-[13px] leading-[1.5] ${
              imageStatus.kind === 'success'
                ? 'border-status-good-fg/25 bg-status-good-bg text-status-good-fg'
                : 'border-status-warn-fg/30 bg-status-warn-bg text-status-warn-fg'
            }`}
            data-testid="origin-image-decode-status"
          >
            {imageStatus.kind === 'success'
              ? t('originImageDecodedSuccess')
              : t(getOriginImageDecodeErrorKey(imageStatus.reason))}
          </div>
        )}

        {historyEntries.length > 0 && (
          <div
            className="mt-[14px] border-t-[1px] border-solid border-border-subtle pt-[14px]"
            data-testid="origin-history-section"
          >
            <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
              <div className="min-w-0">
                <div className="text-[13px] font-bold text-fg-primary">
                  {t('originHistoryHeading')}
                </div>
                <div className="text-[12px] leading-[1.45] text-fg-secondary">
                  {t('originHistoryPrivacyNote')}
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-[44px] shrink-0 sm:min-h-8"
                data-testid="origin-history-clear-btn"
                onClick={handleClearHistory}
              >
                {t('originHistoryClearBtn')}
              </Button>
            </div>
            <div className="flex flex-wrap gap-[8px]">
              {historyEntries.map((entry) => (
                <Button
                  key={entry.code}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-[44px] max-w-full min-w-0 sm:min-h-9"
                  data-testid="origin-history-chip"
                  onClick={() => handleSelectHistoryEntry(entry)}
                >
                  <span className="truncate font-mono text-[12px]">
                    {entry.displayLabel}
                  </span>
                </Button>
              ))}
            </div>
          </div>
        )}
      </Card>

      {/* Verification result card */}
      {activeVerification && (
        <Card
          className="p-[20px] shadow-xs sm:p-[24px]"
          data-testid="origin-result-card"
        >
          {(activeVerification.kind === 'ean13' ||
            activeVerification.kind === 'ean8' ||
            activeVerification.kind === 'upca') && (
            <div className="flex flex-col gap-[16px]">
              <div className="flex flex-wrap items-center justify-between gap-[8px]">
                <h2 className="m-[0px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                  <InspectIcon
                    name="shieldCheck"
                    aria-hidden="true"
                    className="shrink-0 text-ink-primary"
                  />
                  <span>{t('originPanelHeading')}</span>
                </h2>
                <Badge
                  variant={
                    activeVerification.validChecksum ? 'success' : 'danger'
                  }
                  className="max-w-full text-left whitespace-normal"
                  data-testid="origin-checksum-badge"
                >
                  <InspectIcon
                    name={
                      activeVerification.validChecksum
                        ? 'checkCircleFill'
                        : 'exclamationTriangleFill'
                    }
                    aria-hidden="true"
                  />
                  {activeVerification.validChecksum
                    ? t('originChecksumValidBadge')
                    : t('originChecksumInvalidBadge')}
                </Badge>
              </div>

              <div className="grid grid-cols-1 gap-[12px] md:grid-cols-3">
                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('originBarcodeFormatLabel')}
                  </div>
                  <div className="text-[15px] font-bold text-fg-primary">
                    {barcodeKindLabel(activeVerification.kind)}
                  </div>
                </div>

                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('originNormalizedCodeLabel')}
                  </div>
                  <div
                    className="rate-tabular break-all font-mono text-[15px] font-bold text-fg-primary"
                    data-testid="origin-formatted-code"
                  >
                    {activeVerification.formattedCode}
                  </div>
                </div>

                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('originGs1CountryLabel')}
                  </div>
                  <div
                    className="text-[15px] font-bold text-fg-primary"
                    data-testid="origin-gs1-country"
                  >
                    {activeVerification.gs1Prefix
                      ? `${isVi ? activeVerification.gs1Prefix.countryNameVi : activeVerification.gs1Prefix.countryNameEn} (${activeVerification.gs1Prefix.prefix})`
                      : t('originGs1Unknown')}
                  </div>
                  {activeVerification.gs1Prefix && (
                    <div className="mt-[4px] text-[12px] leading-[1.45] text-fg-secondary">
                      {t('originGs1PrefixNote', {
                        prefix: activeVerification.gs1Prefix.prefix,
                      })}
                    </div>
                  )}
                </div>
              </div>

              {!activeVerification.validChecksum && (
                <div
                  role="alert"
                  className="rounded-[10px] border-[1px] border-solid border-status-bad-fg/30 bg-status-bad-bg p-[14px] text-[13px] font-medium text-status-bad-fg"
                  data-testid="origin-checksum-error"
                >
                  {t('originChecksumMismatchDetail', {
                    actual: activeVerification.actualCheckDigit,
                    expected: activeVerification.expectedCheckDigit,
                  })}
                </div>
              )}

              {/* Explicit anti-misleading disclaimer */}
              <div
                className="rounded-[10px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg p-[14px] text-[13px] leading-[1.55] text-status-warn-fg"
                data-testid="origin-honest-disclaimer"
              >
                <div className="mb-[4px] flex items-center gap-[8px] font-bold">
                  <InspectIcon
                    name="exclamationTriangleFill"
                    aria-hidden="true"
                    className="shrink-0"
                  />
                  <span>{t('originDisclaimerTitle')}</span>
                </div>
                <p className="m-[0px]!">{t('originDisclaimerBody')}</p>
              </div>

              {/* Rate.vn catalog cross-check */}
              {activeVerification.validChecksum && renderCatalogCrossCheck()}
            </div>
          )}

          {activeVerification.kind === 'imei' && (
            <div className="flex flex-col gap-[16px]">
              <div className="flex flex-wrap items-center justify-between gap-[8px]">
                <h2 className="m-[0px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                  <InspectIcon
                    name="shieldCheck"
                    aria-hidden="true"
                    className="shrink-0 text-ink-primary"
                  />
                  <span>{t('originImeiFormatLabel')}</span>
                </h2>
                <div className="flex flex-wrap items-center gap-[8px]">
                  <Badge
                    variant="info"
                    className="max-w-full text-left whitespace-normal"
                    data-testid="origin-imei-privacy-badge"
                  >
                    {t('originImeiPrivacyBadge')}
                  </Badge>
                  <Badge
                    variant={
                      activeVerification.validChecksum ? 'success' : 'danger'
                    }
                    className="max-w-full text-left whitespace-normal"
                    data-testid="origin-checksum-badge"
                  >
                    <InspectIcon
                      name={
                        activeVerification.validChecksum
                          ? 'checkCircleFill'
                          : 'exclamationTriangleFill'
                      }
                      aria-hidden="true"
                    />
                    {activeVerification.validChecksum
                      ? t('originChecksumValidBadge')
                      : t('originChecksumInvalidBadge')}
                  </Badge>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('originNormalizedCodeLabel')}
                  </div>
                  <div
                    className="rate-tabular break-all font-mono text-[15px] font-bold text-fg-primary"
                    data-testid="origin-formatted-code"
                  >
                    {activeVerification.formattedCode}
                  </div>
                </div>
                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('originImeiTacLabel')}
                  </div>
                  <div className="rate-tabular font-mono text-[15px] font-bold text-fg-primary">
                    {activeVerification.tac}
                  </div>
                </div>
              </div>

              {activeVerification.validChecksum ? (
                <div
                  className="rounded-[10px] border-[1px] border-solid border-status-good-fg/25 bg-status-good-bg p-[14px] text-[13px] leading-[1.5] text-status-good-fg"
                  data-testid="origin-imei-valid-detail"
                >
                  {t('originImeiValidDetail')}
                </div>
              ) : (
                <div
                  role="alert"
                  className="rounded-[10px] border-[1px] border-solid border-status-bad-fg/30 bg-status-bad-bg p-[14px] text-[13px] font-medium text-status-bad-fg"
                  data-testid="origin-checksum-error"
                >
                  {t('originChecksumMismatchDetail', {
                    actual: activeVerification.actualCheckDigit,
                    expected: activeVerification.expectedCheckDigit,
                  })}
                </div>
              )}

              <div
                className="rounded-[10px] border-[1px] border-solid border-status-info-fg/25 bg-status-info-bg p-[14px] text-[13px] leading-[1.5] text-status-info-fg"
                data-testid="origin-imei-privacy-note"
              >
                {t('originImeiPrivacyNote')}
              </div>
            </div>
          )}

          {activeVerification.kind === 'qr_url' && (
            <div className="flex flex-col gap-[16px]">
              <div className="flex flex-wrap items-center justify-between gap-[8px]">
                <h2 className="m-[0px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                  <InspectIcon
                    name="shieldExclamation"
                    aria-hidden="true"
                    className="shrink-0 text-ink-primary"
                  />
                  <span>{t('originQrUrlHeading')}</span>
                </h2>
                <div className="flex flex-wrap items-center gap-[8px]">
                  {gs1DigitalLink && (
                    <Badge
                      variant="info"
                      className="max-w-full text-left whitespace-normal"
                    >
                      {t('originGs1DlBadge')}
                    </Badge>
                  )}
                  <Badge
                    variant={
                      activeVerification.isHttps &&
                      !activeVerification.isPunycode &&
                      !activeVerification.isIpHost &&
                      !activeVerification.hasSuspiciousCredentials
                        ? 'info'
                        : 'warning'
                    }
                    className="max-w-full text-left whitespace-normal"
                  >
                    {activeVerification.isHttps
                      ? t('originQrUrlHttpsSafe')
                      : t('originQrUrlHttpWarn')}
                  </Badge>
                </div>
              </div>

              {/* GS1 Digital Link structured summary card */}
              {gs1DigitalLink && (
                <div
                  className="flex flex-col gap-[14px] rounded-[12px] border-[1px] border-solid border-border-strong bg-elevated/60 p-[16px]"
                  data-testid="origin-gs1-digital-link-card"
                >
                  <div className="flex flex-wrap items-center justify-between gap-[8px]">
                    <h3 className="m-[0px]! flex items-center gap-[8px] text-[16px]! leading-[1.3]! font-bold! text-fg-primary!">
                      <InspectIcon
                        name="shieldCheck"
                        aria-hidden="true"
                        className="shrink-0 text-ink-primary"
                      />
                      <span>{t('originGs1DlHeading')}</span>
                    </h3>
                    <Badge
                      variant={
                        gs1DigitalLink.gtin.validChecksum ? 'success' : 'danger'
                      }
                      className="max-w-full text-left whitespace-normal"
                      data-testid="origin-gs1-dl-checksum-badge"
                    >
                      <InspectIcon
                        name={
                          gs1DigitalLink.gtin.validChecksum
                            ? 'checkCircleFill'
                            : 'exclamationTriangleFill'
                        }
                        aria-hidden="true"
                      />
                      {gs1DigitalLink.gtin.validChecksum
                        ? t('originChecksumValidBadge')
                        : t('originChecksumInvalidBadge')}
                    </Badge>
                  </div>

                  <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2 lg:grid-cols-3">
                    <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]">
                      <div className="mb-[4px] text-[13px] text-fg-secondary">
                        {t('originGs1DlGtinLabel')}
                      </div>
                      <div
                        className="rate-tabular break-all font-mono text-[15px] font-bold text-fg-primary"
                        data-testid="origin-gs1-dl-gtin"
                      >
                        {gs1DigitalLink.gtin.formattedCode}
                      </div>
                      <div className="mt-[4px] text-[12px] text-fg-secondary">
                        {barcodeKindLabel(gs1DigitalLink.gtin.format)}
                        {gs1DigitalLink.gtin.gtin14 !==
                          gs1DigitalLink.gtin.normalizedCode && (
                          <span className="block font-mono">
                            {t('originGs1DlGtin14Note', {
                              gtin14: gs1DigitalLink.gtin.gtin14,
                            })}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]">
                      <div className="mb-[4px] text-[13px] text-fg-secondary">
                        {t('originGs1CountryLabel')}
                      </div>
                      <div
                        className="text-[15px] font-bold text-fg-primary"
                        data-testid="origin-gs1-dl-country"
                      >
                        {gs1DigitalLink.gtin.gs1Prefix
                          ? `${isVi ? gs1DigitalLink.gtin.gs1Prefix.countryNameVi : gs1DigitalLink.gtin.gs1Prefix.countryNameEn} (${gs1DigitalLink.gtin.gs1Prefix.prefix})`
                          : t('originGs1Unknown')}
                      </div>
                      {gs1DigitalLink.gtin.gs1Prefix && (
                        <div className="mt-[4px] text-[12px] leading-[1.45] text-fg-secondary">
                          {t('originGs1PrefixNote', {
                            prefix: gs1DigitalLink.gtin.gs1Prefix.prefix,
                          })}
                        </div>
                      )}
                    </div>

                    {gs1DigitalLink.lot !== null && (
                      <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]">
                        <div className="mb-[4px] text-[13px] text-fg-secondary">
                          {t('originGs1DlLotLabel')}
                        </div>
                        <div
                          className="break-all font-mono text-[15px] font-bold text-fg-primary"
                          data-testid="origin-gs1-dl-lot"
                        >
                          {gs1DigitalLink.lot}
                        </div>
                      </div>
                    )}

                    {gs1DigitalLink.productionDate !== null && (
                      <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]">
                        <div className="mb-[4px] text-[13px] text-fg-secondary">
                          {t('originGs1DlMfgLabel')}
                        </div>
                        <div
                          className="rate-tabular text-[15px] font-bold text-fg-primary"
                          data-testid="origin-gs1-dl-mfg"
                        >
                          {gs1DigitalLink.productionDate.valid
                            ? formatGs1DateDisplay(
                                gs1DigitalLink.productionDate,
                                isVi
                              )
                            : t('originGs1DlDateInvalid', {
                                raw: gs1DigitalLink.productionDate.raw,
                              })}
                        </div>
                      </div>
                    )}

                    {gs1DigitalLink.expiryDate !== null && (
                      <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]">
                        <div className="mb-[4px] text-[13px] text-fg-secondary">
                          {t('originGs1DlExpLabel')}
                        </div>
                        <div
                          className="rate-tabular text-[15px] font-bold text-fg-primary"
                          data-testid="origin-gs1-dl-exp"
                        >
                          {gs1DigitalLink.expiryDate.valid
                            ? formatGs1DateDisplay(
                                gs1DigitalLink.expiryDate,
                                isVi
                              )
                            : gs1DigitalLink.expiryDate.raw}
                        </div>
                        {gs1DigitalLink.expiryDate.valid &&
                          gs1DigitalLink.expiryDate.monthOnly &&
                          gs1DigitalLink.expiryDate.year !== null &&
                          gs1DigitalLink.expiryDate.month !== null &&
                          gs1DigitalLink.expiryDate.effectiveDay !== null && (
                            <div className="mt-[4px] text-[12px] text-fg-secondary">
                              {t('originGs1DlMonthEndNote', {
                                iso: `${gs1DigitalLink.expiryDate.year}-${String(gs1DigitalLink.expiryDate.month).padStart(2, '0')}-${String(gs1DigitalLink.expiryDate.effectiveDay).padStart(2, '0')}`,
                              })}
                            </div>
                          )}
                        {gs1DigitalLink.expiryStatus !== null && (
                          <div className="mt-[6px]">
                            <Badge
                              variant={
                                gs1DigitalLink.expiryStatus === 'valid'
                                  ? 'success'
                                  : gs1DigitalLink.expiryStatus === 'expired'
                                    ? 'danger'
                                    : 'warning'
                              }
                              className="max-w-full text-left whitespace-normal"
                              data-testid="origin-gs1-dl-exp-status"
                            >
                              {gs1DigitalLink.expiryStatus === 'valid'
                                ? t('originGs1DlExpValidBadge')
                                : gs1DigitalLink.expiryStatus === 'expired'
                                  ? t('originGs1DlExpExpiredBadge')
                                  : t('originGs1DlDateInvalid', {
                                      raw: gs1DigitalLink.expiryDate.raw,
                                    })}
                            </Badge>
                          </div>
                        )}
                      </div>
                    )}

                    {gs1DigitalLink.hasSerial &&
                      gs1DigitalLink.maskedSerial !== null && (
                        <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]">
                          <div className="mb-[4px] text-[13px] text-fg-secondary">
                            {t('originGs1DlSerialLabel')}
                          </div>
                          <div
                            className="break-all font-mono text-[15px] font-bold text-fg-primary"
                            data-testid="origin-gs1-dl-serial"
                          >
                            {gs1DigitalLink.maskedSerial}
                          </div>
                          <div className="mt-[6px]">
                            <Badge
                              variant="info"
                              className="max-w-full text-left whitespace-normal"
                              data-testid="origin-gs1-dl-serial-privacy"
                            >
                              {t('originGs1DlSerialPrivacyBadge')}
                            </Badge>
                          </div>
                        </div>
                      )}
                  </div>

                  {!gs1DigitalLink.gtin.validChecksum && (
                    <div
                      role="alert"
                      className="rounded-[10px] border-[1px] border-solid border-status-bad-fg/30 bg-status-bad-bg p-[14px] text-[13px] font-medium text-status-bad-fg"
                      data-testid="origin-gs1-dl-checksum-error"
                    >
                      {t('originChecksumMismatchDetail', {
                        actual: gs1DigitalLink.gtin.actualCheckDigit,
                        expected: gs1DigitalLink.gtin.expectedCheckDigit,
                      })}
                    </div>
                  )}

                  {gs1DigitalLink.hasSerial && (
                    <div className="rounded-[10px] border-[1px] border-solid border-status-info-fg/25 bg-status-info-bg p-[12px] text-[13px] leading-[1.5] text-status-info-fg">
                      {t('originGs1DlSerialPrivacyNote')}
                    </div>
                  )}

                  <div
                    className="rounded-[10px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg p-[14px] text-[13px] leading-[1.55] text-status-warn-fg"
                    data-testid="origin-honest-disclaimer"
                  >
                    <div className="mb-[4px] flex items-center gap-[8px] font-bold">
                      <InspectIcon
                        name="exclamationTriangleFill"
                        aria-hidden="true"
                        className="shrink-0"
                      />
                      <span>{t('originDisclaimerTitle')}</span>
                    </div>
                    <p className="m-[0px]!">{t('originDisclaimerBody')}</p>
                  </div>

                  {gs1DigitalLink.gtin.validChecksum &&
                    renderCatalogCrossCheck()}
                </div>
              )}

              <div className="rounded-[10px] border-[1px] border-solid border-border-strong bg-elevated p-[14px]">
                <div className="mb-[6px] break-all text-[12px] font-semibold text-fg-secondary">
                  {t('originQrUrlHostnameLabel')}: {activeVerification.hostname}
                </div>
                <div
                  className="break-all font-mono text-[13px] text-fg-primary"
                  data-testid="origin-qr-url-preview"
                >
                  {sanitizedQrUrl
                    ? sanitizedQrUrl.maskedUrl
                    : activeVerification.normalizedUrl}
                </div>
              </div>

              {!gs1DigitalLink &&
                (sanitizedQrUrl?.hasSerial ||
                  sanitizedQrUrl?.hasSensitiveData) && (
                  <div
                    className="rounded-[10px] border-[1px] border-solid border-status-info-fg/25 bg-status-info-bg p-[12px] text-[13px] leading-[1.5] text-status-info-fg"
                    data-testid="origin-qr-sensitive-privacy-note"
                  >
                    {t('originGs1DlSerialPrivacyNote')}
                  </div>
                )}

              {(activeVerification.isPunycode ||
                activeVerification.isIpHost ||
                activeVerification.hasSuspiciousCredentials ||
                !activeVerification.safeToInspect) && (
                <div
                  role="alert"
                  className="flex flex-col gap-[6px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg p-[14px] text-[13px] text-status-warn-fg"
                >
                  {activeVerification.isPunycode && (
                    <div>{t('originQrUrlPunycodeWarn')}</div>
                  )}
                  {activeVerification.isIpHost && (
                    <div>{t('originQrUrlIpWarn')}</div>
                  )}
                  {activeVerification.hasSuspiciousCredentials && (
                    <div>{t('originQrUrlCredsWarn')}</div>
                  )}
                  {!activeVerification.safeToInspect && (
                    <div>{t('originQrUrlLocalBlocked')}</div>
                  )}
                </div>
              )}

              {activeVerification.safeToInspect && (
                <div>
                  <Button
                    type="button"
                    variant="primary"
                    size="default"
                    wrap
                    className="min-h-[44px] w-full sm:w-auto"
                    data-testid="origin-qr-handoff-btn"
                    onClick={() =>
                      onInspectUrl(
                        sanitizedQrUrl
                          ? sanitizedQrUrl.safeHandoffUrl
                          : activeVerification.normalizedUrl
                      )
                    }
                  >
                    <InspectIcon name="shieldCheck" aria-hidden="true" />
                    <span>{t('originQrUrlInspectBtn')}</span>
                  </Button>
                </div>
              )}
            </div>
          )}

          {activeVerification.kind === 'qr_text' && standaloneGtin14 && (
            <div className="flex flex-col gap-[16px]">
              <div className="flex flex-wrap items-center justify-between gap-[8px]">
                <h2 className="m-[0px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                  <InspectIcon
                    name="shieldCheck"
                    aria-hidden="true"
                    className="shrink-0 text-ink-primary"
                  />
                  <span>{t('originPanelHeading')}</span>
                </h2>
                <Badge
                  variant="success"
                  className="max-w-full text-left whitespace-normal"
                  data-testid="origin-checksum-badge"
                >
                  <InspectIcon name="checkCircleFill" aria-hidden="true" />
                  {t('originChecksumValidBadge')}
                </Badge>
              </div>

              <div className="grid grid-cols-1 gap-[12px] md:grid-cols-3">
                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('originBarcodeFormatLabel')}
                  </div>
                  <div className="text-[15px] font-bold text-fg-primary">
                    {barcodeKindLabel('gtin14')}
                  </div>
                </div>

                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('originNormalizedCodeLabel')}
                  </div>
                  <div
                    className="rate-tabular break-all font-mono text-[15px] font-bold text-fg-primary"
                    data-testid="origin-formatted-code"
                  >
                    {standaloneGtin14.formattedCode}
                  </div>
                </div>

                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                    {t('originGs1CountryLabel')}
                  </div>
                  <div
                    className="text-[15px] font-bold text-fg-primary"
                    data-testid="origin-gs1-country"
                  >
                    {standaloneGtin14.gs1Prefix
                      ? `${isVi ? standaloneGtin14.gs1Prefix.countryNameVi : standaloneGtin14.gs1Prefix.countryNameEn} (${standaloneGtin14.gs1Prefix.prefix})`
                      : t('originGs1Unknown')}
                  </div>
                  {standaloneGtin14.gs1Prefix && (
                    <div className="mt-[4px] text-[12px] leading-[1.45] text-fg-secondary">
                      {t('originGs1PrefixNote', {
                        prefix: standaloneGtin14.gs1Prefix.prefix,
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Explicit anti-misleading disclaimer */}
              <div
                className="rounded-[10px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg p-[14px] text-[13px] leading-[1.55] text-status-warn-fg"
                data-testid="origin-honest-disclaimer"
              >
                <div className="mb-[4px] flex items-center gap-[8px] font-bold">
                  <InspectIcon
                    name="exclamationTriangleFill"
                    aria-hidden="true"
                    className="shrink-0"
                  />
                  <span>{t('originDisclaimerTitle')}</span>
                </div>
                <p className="m-[0px]!">{t('originDisclaimerBody')}</p>
              </div>

              {/* Rate.vn catalog cross-check */}
              {renderCatalogCrossCheck()}
            </div>
          )}

          {activeVerification.kind === 'qr_text' && !standaloneGtin14 && (
            <div className="flex flex-col gap-[14px]">
              <div className="flex flex-wrap items-center justify-between gap-[8px]">
                <h2 className="m-[0px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                  <InspectIcon
                    name="shieldCheck"
                    aria-hidden="true"
                    className="shrink-0 text-ink-primary"
                  />
                  <span>{t('originQrTextHeading')}</span>
                </h2>
                <Badge
                  variant={
                    activeVerification.subtype === 'unsafe_scheme'
                      ? 'danger'
                      : 'secondary'
                  }
                  className="max-w-full text-left whitespace-normal"
                >
                  {activeVerification.subtype === 'unsafe_scheme'
                    ? `${activeVerification.unsafeScheme ?? 'unsafe'}:`
                    : t(qrSubtypeTranslationKey(activeVerification.subtype))}
                </Badge>
              </div>

              {activeVerification.subtype === 'unsafe_scheme' ? (
                <div
                  role="alert"
                  className="rounded-[10px] border-[1px] border-solid border-status-bad-fg/30 bg-status-bad-bg p-[14px] text-[13px] font-medium text-status-bad-fg"
                >
                  {t('originQrTextUnsafeWarn', {
                    scheme: activeVerification.unsafeScheme ?? 'unsafe',
                  })}
                </div>
              ) : (
                <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                  {t('originQrTextNotice')}
                </p>
              )}

              <pre
                className="m-[0px] overflow-x-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] font-mono text-[13px] whitespace-pre-wrap break-words text-fg-primary"
                data-testid="origin-qr-text-preview"
              >
                {activeVerification.safePreview}
              </pre>
            </div>
          )}
        </Card>
      )}

      {/* Honest limitation banner when no code has been submitted yet */}
      {!activeVerification && (
        <div
          className="rounded-[12px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg p-[16px] text-[13px] leading-[1.55] text-status-warn-fg"
          data-testid="origin-honest-disclaimer"
        >
          <div className="mb-[4px] flex items-center gap-[8px] font-bold">
            <InspectIcon
              name="exclamationTriangleFill"
              aria-hidden="true"
              className="shrink-0"
            />
            <span>{t('originDisclaimerTitle')}</span>
          </div>
          <p className="m-[0px]!">{t('originDisclaimerBody')}</p>
        </div>
      )}

      {/* Official Brand Warranty & IMEI Portals */}
      <Card
        className="p-[20px] shadow-xs sm:p-[24px]"
        data-testid="origin-brand-portals-card"
      >
        <div className="mb-[14px]">
          <h2 className="mt-[0px]! mb-[4px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
            {t('originBrandPortalsHeading')}
          </h2>
          <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('originBrandPortalsDesc')}
          </p>
        </div>

        <div className="grid grid-cols-1 gap-[10px] sm:grid-cols-2 lg:grid-cols-3">
          {OFFICIAL_BRAND_WARRANTY_PORTALS.map((portal) => (
            <a
              key={portal.id}
              href={portal.url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-[44px] items-center justify-between gap-[10px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[14px] py-[10px] text-fg-primary transition-colors hover:border-border-strong hover:bg-surface"
            >
              <div className="min-w-0">
                <div className="truncate text-[14px] font-semibold text-fg-primary">
                  {isVi ? portal.labelVi : portal.labelEn}
                </div>
                <div className="text-[12px] text-fg-secondary">
                  {portal.accepts === 'imei_or_serial'
                    ? t('originBrandAcceptsImeiOrSerial')
                    : portal.accepts === 'imei'
                      ? t('originBrandAcceptsImei')
                      : t('originBrandAcceptsSerial')}
                </div>
              </div>
              <InspectIcon
                name="arrowRight"
                aria-hidden="true"
                className="shrink-0 text-fg-secondary"
              />
            </a>
          ))}
        </div>
      </Card>

      {/* Vietnam Packaging Checklist & Regulatory Lookup Portals */}
      <Card
        className="p-[20px] shadow-xs sm:p-[24px]"
        data-testid="origin-vn-checklist-card"
      >
        <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
          <div>
            <h2 className="mt-[0px]! mb-[4px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
              {t('originChecklistHeading')}
            </h2>
            <p className="m-[0px]! text-[13px]! text-fg-secondary!">
              {t('originChecklistSummary')}
            </p>
          </div>
          <Badge
            variant="info"
            className="max-w-full text-left whitespace-normal"
          >
            {t('originChecklistBadge')}
          </Badge>
        </div>

        <div className="mb-[20px] grid grid-cols-1 gap-[12px] md:grid-cols-2">
          {VIETNAM_SUBLABEL_CHECKLIST.map((item, idx) => (
            <div
              key={item.id}
              className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]"
            >
              <div className="mb-[4px] flex items-center gap-[8px] text-[14px] font-bold text-fg-primary">
                <span className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] bg-brand-bg text-[12px] font-bold text-ink-primary">
                  {idx + 1}
                </span>
                <span>{isVi ? item.titleVi : item.titleEn}</span>
              </div>
              <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                {isVi ? item.detailVi : item.detailEn}
              </p>
            </div>
          ))}
        </div>

        <h3 className="mt-[0px]! mb-[10px]! text-[15px]! leading-[1.3]! font-bold! text-fg-primary!">
          {t('originRegulatoryHeading')}
        </h3>
        <div className="grid grid-cols-1 gap-[10px] md:grid-cols-3">
          {VIETNAM_REGULATORY_PORTALS.map((portal) => (
            <a
              key={portal.id}
              href={portal.url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-[44px] flex-col justify-between gap-[6px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] text-fg-primary transition-colors hover:border-border-strong hover:bg-surface"
            >
              <div>
                <div className="mb-[2px] text-[14px] font-bold text-fg-primary">
                  {isVi ? portal.authorityVi : portal.authorityEn}
                </div>
                <div className="mb-[4px] text-[12px] font-medium text-ink-primary">
                  {isVi ? portal.sectorVi : portal.sectorEn}
                </div>
                <div className="text-[12px] leading-[1.45] text-fg-secondary">
                  {isVi ? portal.licenseHintVi : portal.licenseHintEn}
                </div>
              </div>
              <div className="flex items-center justify-between gap-[6px] pt-[4px] font-mono text-[12px] text-fg-secondary">
                <span className="truncate">{portal.domain}</span>
                <InspectIcon
                  name="arrowRight"
                  aria-hidden="true"
                  className="shrink-0"
                />
              </div>
            </a>
          ))}
        </div>
      </Card>
    </div>
  );
}

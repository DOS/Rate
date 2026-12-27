'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { InspectIcon } from '@/components/inspect/InspectIcon';
import OriginCatalogMatchCard from '@/components/inspect/OriginCatalogMatchCard';
import {
  ORIGIN_LOOKUP_REQUEST_TIMEOUT_MS,
  extractCatalogLookupGtin,
  fetchOriginCatalogLookup,
  parseStandaloneGtin14,
  type OriginCatalogLookupOutcome,
} from '@/components/inspect/origin-catalog-lookup';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
} from '@/lib/client-guards';
import {
  OFFICIAL_BRAND_WARRANTY_PORTALS,
  VIETNAM_REGULATORY_PORTALS,
  VIETNAM_SUBLABEL_CHECKLIST,
  isLocalOrPrivateHost,
  sanitizeOriginInput,
  verifyOriginCode,
  type OriginVerificationResult,
  type QrTextSubtype,
} from '@/lib/origin-code-verify';
import {
  parseGs1DigitalLink,
  sanitizeOriginQrUrl,
  type Gs1DateInfo,
  type Gs1GtinFormat,
  type SanitizedOriginQrUrl,
} from '@/lib/origin-gs1-digital-link';
import {
  ORIGIN_IMAGE_ACCEPT_ATTR,
  ORIGIN_IMAGE_DECODE_TIMEOUT_MS,
  decodeOriginImageFile,
  getOriginImageDecodeErrorKey,
  validateOriginImageFile,
  type OriginImageDecodeError,
  type OriginImageDecodeResult,
  type OriginImageFileLike,
} from '@/lib/origin-image-decode';
import {
  clearOriginHistory,
  readOriginHistory,
  recordOriginHistory,
  type OriginHistoryEntry,
  type OriginHistoryKind,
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

export type ImageUploadStatus =
  | { readonly kind: 'success' }
  | { readonly kind: 'error'; readonly reason: OriginImageDecodeError };

export interface LocalVerificationOverride {
  readonly baseProp: OriginVerificationResult | null;
  readonly source: 'image' | 'history';
  readonly result: OriginVerificationResult;
}

export const ORIGIN_CATALOG_LOOKUP_OUTER_TIMEOUT_MS =
  ORIGIN_LOOKUP_REQUEST_TIMEOUT_MS + 2_000;
export const ORIGIN_IMAGE_DECODE_OUTER_TIMEOUT_MS =
  ORIGIN_IMAGE_DECODE_TIMEOUT_MS + 2_000;
export const MAX_QUICK_SEARCH_NAME_LENGTH = 200;

const MAX_OUTER_TIMEOUT_MS = 60_000;
const MAX_DECODED_ORIGIN_PAYLOAD_LENGTH = 2_048;
const MAX_SANITIZED_QR_URL_LENGTH = 8_192;
const MAX_SAFE_HISTORY_ENTRIES = 16;

const LOOKUP_TIMEOUT_SENTINEL = Symbol('origin_lookup_outer_timeout');
const LOOKUP_ABORTED_SENTINEL = Symbol('origin_lookup_outer_aborted');

const VALID_IMAGE_DECODE_ERRORS: ReadonlySet<OriginImageDecodeError> = new Set([
  'empty_file',
  'invalid_type',
  'file_too_large',
  'unsupported_browser',
  'no_code_found',
  'decode_failed',
]);

const VALID_VERIFICATION_KINDS: ReadonlySet<OriginVerificationResult['kind']> =
  new Set(['ean13', 'ean8', 'upca', 'imei', 'qr_url', 'qr_text']);

const VALID_HISTORY_KINDS: ReadonlySet<OriginHistoryKind> = new Set([
  'ean13',
  'ean8',
  'upca',
  'qr_url',
  'gs1_digital_link',
]);

class OriginPanelOperationTimeoutError extends Error {
  constructor(operation: string) {
    super(`Origin panel operation timed out: ${operation}`);
    this.name = 'OriginPanelOperationTimeoutError';
  }
}

function resolveBoundedTimeoutMs(
  candidate: unknown,
  fallbackMs: number
): number {
  if (
    typeof candidate === 'number' &&
    Number.isFinite(candidate) &&
    candidate >= 1
  ) {
    return Math.min(Math.floor(candidate), MAX_OUTER_TIMEOUT_MS);
  }
  return fallbackMs;
}

function safeAbortController(
  controller: AbortController | null | undefined
): void {
  if (!controller) return;
  try {
    controller.abort();
  } catch {
    // Ignore abort errors on custom or already-aborted controllers.
  }
}

function isSignalAbortedSafe(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

function isValidImageDecodeError(
  value: unknown
): value is OriginImageDecodeError {
  return (
    typeof value === 'string' &&
    VALID_IMAGE_DECODE_ERRORS.has(value as OriginImageDecodeError)
  );
}

function isValidOriginVerificationResult(
  value: unknown
): value is OriginVerificationResult {
  if (!isPlainRecord(value)) return false;
  const kind = readSafeOwnProp(value, 'kind');
  return (
    typeof kind === 'string' &&
    VALID_VERIFICATION_KINDS.has(kind as OriginVerificationResult['kind'])
  );
}

async function withBoundedTimeout<T>(
  operation: () => Promise<T> | T,
  timeoutMs: number,
  fallbackMs: number,
  label: string
): Promise<T> {
  const effectiveTimeoutMs = resolveBoundedTimeoutMs(timeoutMs, fallbackMs);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const opPromise = Promise.resolve().then(() => operation());
  // Suppress late rejections if timeout wins the race.
  opPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new OriginPanelOperationTimeoutError(label));
    }, effectiveTimeoutMs);
  });

  try {
    return await Promise.race([opPromise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

export function normalizeOriginCatalogLookupOutcome(
  gtin: string,
  raw: unknown
): OriginCatalogLookupOutcome {
  if (!isPlainRecord(raw)) {
    return { status: 'error', gtin };
  }
  const status = readSafeOwnProp(raw, 'status');
  if (status === 'idle') {
    return { status: 'idle' };
  }
  const rawGtin = readSafeOwnProp(raw, 'gtin');
  const resolvedGtin =
    typeof rawGtin === 'string' && rawGtin.trim().length > 0 ? rawGtin : gtin;

  if (status === 'matched') {
    const match = readSafeOwnProp(raw, 'match');
    if (
      isPlainRecord(match) &&
      typeof readSafeOwnProp(match, 'masterProductId') === 'string' &&
      typeof readSafeOwnProp(match, 'name') === 'string' &&
      typeof readSafeOwnProp(match, 'href') === 'string'
    ) {
      return {
        status: 'matched',
        gtin: resolvedGtin,
        match: match as unknown as Extract<
          OriginCatalogLookupOutcome,
          { readonly status: 'matched' }
        >['match'],
      };
    }
    return { status: 'error', gtin };
  }

  if (status === 'unmatched') {
    const schemaReady = readSafeOwnProp(raw, 'schemaReady');
    if (typeof schemaReady === 'boolean') {
      return { status: 'unmatched', gtin: resolvedGtin, schemaReady };
    }
    return { status: 'error', gtin };
  }

  if (status === 'rate_limited') {
    return { status: 'rate_limited', gtin: resolvedGtin };
  }

  if (status === 'error') {
    return { status: 'error', gtin: resolvedGtin };
  }

  // Never allow a settled lookup to stick in `loading` or an unknown status.
  return { status: 'error', gtin };
}

export interface RunOriginCatalogLookupFlowOptions {
  readonly gtin: string | null | undefined;
  readonly abortRef: { current: AbortController | null };
  readonly isMountedRef: { readonly current: boolean };
  readonly lookupSeqRef: { current: number };
  readonly setCatalogLookup: (outcome: OriginCatalogLookupOutcome) => void;
  readonly fetchLookup?: (
    gtin: string,
    options?: { readonly signal?: AbortSignal }
  ) => Promise<OriginCatalogLookupOutcome | null>;
  readonly timeoutMs?: number;
  readonly createAbortController?: () => AbortController;
}

export function startOriginCatalogLookup(
  options: RunOriginCatalogLookupFlowOptions
): {
  readonly promise: Promise<OriginCatalogLookupOutcome | null>;
  readonly cancel: () => void;
} {
  safeAbortController(options.abortRef.current);
  options.abortRef.current = null;
  const seq = ++options.lookupSeqRef.current;

  const normalizedGtin =
    typeof options.gtin === 'string' ? options.gtin.trim() : '';

  if (!normalizedGtin) {
    if (options.isMountedRef.current) {
      options.setCatalogLookup({ status: 'idle' });
    }
    return {
      promise: Promise.resolve({ status: 'idle' }),
      cancel: () => {},
    };
  }

  if (!options.isMountedRef.current) {
    return {
      promise: Promise.resolve(null),
      cancel: () => {},
    };
  }

  const controller =
    typeof options.createAbortController === 'function'
      ? options.createAbortController()
      : new AbortController();
  options.abortRef.current = controller;

  let cancelled = false;
  let timedOut = false;

  const isActive = () =>
    !cancelled &&
    options.isMountedRef.current &&
    options.lookupSeqRef.current === seq;

  const cancel = () => {
    cancelled = true;
    options.lookupSeqRef.current += 1;
    safeAbortController(controller);
    if (options.abortRef.current === controller) {
      options.abortRef.current = null;
    }
  };

  options.setCatalogLookup({ status: 'loading', gtin: normalizedGtin });

  const fetchFn =
    typeof options.fetchLookup === 'function'
      ? options.fetchLookup
      : fetchOriginCatalogLookup;
  const timeoutMs = resolveBoundedTimeoutMs(
    options.timeoutMs,
    ORIGIN_CATALOG_LOOKUP_OUTER_TIMEOUT_MS
  );

  const promise = (async (): Promise<OriginCatalogLookupOutcome | null> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const signal = controller.signal;

    const workPromise = Promise.resolve().then(() => {
      if (!isActive() || isSignalAbortedSafe(signal)) {
        return null;
      }
      return fetchFn(normalizedGtin, { signal });
    });
    // Suppress late rejections if timeout or cancellation settles first.
    workPromise.catch(() => {});

    const timeoutPromise = new Promise<typeof LOOKUP_TIMEOUT_SENTINEL>(
      (resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          safeAbortController(controller);
          resolve(LOOKUP_TIMEOUT_SENTINEL);
        }, timeoutMs);
      }
    );

    const abortPromise = new Promise<typeof LOOKUP_ABORTED_SENTINEL>(
      (resolve) => {
        if (isSignalAbortedSafe(signal)) {
          if (!timedOut) {
            resolve(LOOKUP_ABORTED_SENTINEL);
          }
          return;
        }
        onAbort = () => {
          if (!timedOut) {
            resolve(LOOKUP_ABORTED_SENTINEL);
          }
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          // Ignore non-standard AbortSignal implementations.
        }
      }
    );

    try {
      const raced = await Promise.race([
        workPromise,
        timeoutPromise,
        abortPromise,
      ]);

      if (!isActive()) {
        return null;
      }

      if (raced === LOOKUP_TIMEOUT_SENTINEL || timedOut) {
        const errorOutcome: OriginCatalogLookupOutcome = {
          status: 'error',
          gtin: normalizedGtin,
        };
        options.setCatalogLookup(errorOutcome);
        return errorOutcome;
      }

      if (raced === LOOKUP_ABORTED_SENTINEL || isSignalAbortedSafe(signal)) {
        return null;
      }

      if (raced === null) {
        const errorOutcome: OriginCatalogLookupOutcome = {
          status: 'error',
          gtin: normalizedGtin,
        };
        options.setCatalogLookup(errorOutcome);
        return errorOutcome;
      }

      const normalized = normalizeOriginCatalogLookupOutcome(
        normalizedGtin,
        raced
      );
      options.setCatalogLookup(normalized);
      return normalized;
    } catch {
      if (!isActive()) {
        return null;
      }
      if (!timedOut && isSignalAbortedSafe(signal)) {
        return null;
      }
      const errorOutcome: OriginCatalogLookupOutcome = {
        status: 'error',
        gtin: normalizedGtin,
      };
      options.setCatalogLookup(errorOutcome);
      return errorOutcome;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore non-standard AbortSignal implementations.
        }
      }
      if (options.abortRef.current === controller) {
        options.abortRef.current = null;
      }
    }
  })();

  return { promise, cancel };
}

export type OriginImagePreflightResult =
  | { readonly kind: 'empty' }
  | { readonly kind: 'ok'; readonly file: Blob & OriginImageFileLike }
  | { readonly kind: 'error'; readonly reason: OriginImageDecodeError };

export function preflightOriginImageFile(
  file: unknown
): OriginImagePreflightResult {
  if (file === null || file === undefined) {
    return { kind: 'empty' };
  }
  if (typeof file !== 'object') {
    return { kind: 'error', reason: 'invalid_type' };
  }

  let size: unknown;
  let type: unknown;
  let name: unknown;
  try {
    const candidate = file as {
      readonly size?: unknown;
      readonly type?: unknown;
      readonly name?: unknown;
    };
    size = candidate.size;
    type = candidate.type;
    name = candidate.name;
  } catch {
    return { kind: 'error', reason: 'decode_failed' };
  }

  if (
    (type !== undefined && typeof type !== 'string') ||
    (name !== undefined && typeof name !== 'string')
  ) {
    return { kind: 'error', reason: 'invalid_type' };
  }

  const validationError = validateOriginImageFile({
    size: size as number,
    type: typeof type === 'string' ? type : '',
    name: typeof name === 'string' ? name : '',
  });
  if (validationError) {
    return { kind: 'error', reason: validationError };
  }

  return { kind: 'ok', file: file as Blob & OriginImageFileLike };
}

export function validateDecodedOriginPayload(
  raw: unknown
): OriginImageDecodeResult {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: 'decode_failed' };
  }
  const okProp = readSafeOwnProp(raw, 'ok');
  if (okProp === true) {
    const rawValue = readSafeOwnProp(raw, 'rawValue');
    if (typeof rawValue !== 'string') {
      return { ok: false, reason: 'decode_failed' };
    }
    const bounded = sliceUtf16Safe(rawValue, MAX_DECODED_ORIGIN_PAYLOAD_LENGTH);
    const clean = sanitizeOriginInput(bounded);
    if (!clean) {
      return { ok: false, reason: 'no_code_found' };
    }
    const rawFormat = readSafeOwnProp(raw, 'format');
    const format =
      typeof rawFormat === 'string' && rawFormat.trim().length > 0
        ? sanitizeInlineText(rawFormat, 64, true) || null
        : null;
    return { ok: true, rawValue: clean, format };
  }

  if (okProp === false) {
    const reason = readSafeOwnProp(raw, 'reason');
    if (isValidImageDecodeError(reason)) {
      return { ok: false, reason };
    }
  }

  return { ok: false, reason: 'decode_failed' };
}

export interface RunOriginImageUploadFlowOptions {
  readonly file: unknown;
  readonly isMountedRef: { readonly current: boolean };
  readonly imageDecodeSeqRef: { current: number };
  readonly latestVerificationRef: {
    readonly current: OriginVerificationResult | null;
  };
  readonly setImageDecoding: (decoding: boolean) => void;
  readonly setImageStatus: (status: ImageUploadStatus | null) => void;
  readonly setLocalOverride: (
    override: LocalVerificationOverride | null
  ) => void;
  readonly decodeFile?: (
    file: Blob & OriginImageFileLike
  ) => Promise<OriginImageDecodeResult>;
  readonly verifyCode?: (raw: string) => OriginVerificationResult | null;
  readonly timeoutMs?: number;
}

export async function runOriginImageUploadFlow(
  options: RunOriginImageUploadFlowOptions
): Promise<ImageUploadStatus | null> {
  if (!options.isMountedRef.current) return null;

  const preflight = preflightOriginImageFile(options.file);
  if (preflight.kind === 'empty') {
    return null;
  }

  const seq = ++options.imageDecodeSeqRef.current;
  const isCurrent = () =>
    options.isMountedRef.current && options.imageDecodeSeqRef.current === seq;

  if (preflight.kind === 'error') {
    const status: ImageUploadStatus = {
      kind: 'error',
      reason: preflight.reason,
    };
    options.setImageDecoding(false);
    options.setImageStatus(status);
    return status;
  }

  options.setImageDecoding(true);
  options.setImageStatus(null);

  const decodeFn =
    typeof options.decodeFile === 'function'
      ? options.decodeFile
      : decodeOriginImageFile;
  const verifyFn =
    typeof options.verifyCode === 'function'
      ? options.verifyCode
      : verifyOriginCode;
  const timeoutMs = resolveBoundedTimeoutMs(
    options.timeoutMs,
    ORIGIN_IMAGE_DECODE_OUTER_TIMEOUT_MS
  );

  try {
    const rawDecoded = await withBoundedTimeout(
      () => decodeFn(preflight.file),
      timeoutMs,
      ORIGIN_IMAGE_DECODE_OUTER_TIMEOUT_MS,
      'decodeOriginImageFile'
    );
    if (!isCurrent()) return null;

    const decoded = validateDecodedOriginPayload(rawDecoded);
    if (!decoded.ok) {
      const status: ImageUploadStatus = {
        kind: 'error',
        reason: decoded.reason,
      };
      options.setImageStatus(status);
      return status;
    }

    const verified = verifyFn(decoded.rawValue);
    if (!isCurrent()) return null;

    if (!isValidOriginVerificationResult(verified)) {
      const status: ImageUploadStatus = {
        kind: 'error',
        reason: 'no_code_found',
      };
      options.setImageStatus(status);
      return status;
    }

    options.setLocalOverride({
      baseProp: options.latestVerificationRef.current,
      source: 'image',
      result: verified,
    });
    const status: ImageUploadStatus = { kind: 'success' };
    options.setImageStatus(status);
    return status;
  } catch {
    if (!isCurrent()) return null;
    const status: ImageUploadStatus = {
      kind: 'error',
      reason: 'decode_failed',
    };
    options.setImageStatus(status);
    return status;
  } finally {
    if (isCurrent()) {
      options.setImageDecoding(false);
    }
  }
}

function isValidHttpHandoffUrl(
  rawUrl: unknown,
  rejectLocalOrPrivate: boolean
): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_SANITIZED_QR_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed !== rawUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return false;
  }
  if (rejectLocalOrPrivate && isLocalOrPrivateHost(parsed.hostname)) {
    return false;
  }
  return true;
}

export function safeSanitizeOriginQrUrl(
  rawUrl: unknown,
  sanitizeFn: (raw: string) => SanitizedOriginQrUrl = sanitizeOriginQrUrl
): SanitizedOriginQrUrl | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return null;
  }
  let raw: unknown;
  try {
    raw = sanitizeFn(rawUrl);
  } catch {
    return null;
  }
  if (!isPlainRecord(raw)) {
    return null;
  }
  const maskedUrl = readSafeOwnProp(raw, 'maskedUrl');
  const rawSafeHandoffUrl = readSafeOwnProp(raw, 'safeHandoffUrl');
  const hasSerial = readSafeOwnProp(raw, 'hasSerial');
  const hasSensitiveData = readSafeOwnProp(raw, 'hasSensitiveData');

  if (
    typeof maskedUrl !== 'string' ||
    !maskedUrl.trim() ||
    HAS_CONTROL_CHAR_RE.test(maskedUrl) ||
    HAS_LONE_SURROGATE_RE.test(maskedUrl) ||
    typeof hasSerial !== 'boolean' ||
    typeof hasSensitiveData !== 'boolean'
  ) {
    return null;
  }

  // Validate `safeHandoffUrl` independently so a rejected handoff still
  // preserves `maskedUrl` and privacy flags for on-screen display.
  const validatedHandoffUrl = isValidHttpHandoffUrl(rawSafeHandoffUrl, false)
    ? rawSafeHandoffUrl
    : '';

  if (!validatedHandoffUrl && !isValidHttpHandoffUrl(maskedUrl, false)) {
    return null;
  }

  return {
    maskedUrl,
    safeHandoffUrl: validatedHandoffUrl,
    hasSerial,
    hasSensitiveData,
  };
}

export function resolveSafeQrHandoffUrl(
  sanitizedQrUrl: SanitizedOriginQrUrl | null | undefined,
  safeToInspect = true
): string | null {
  if (!safeToInspect || !sanitizedQrUrl || !isPlainRecord(sanitizedQrUrl)) {
    return null;
  }
  const safeHandoffUrl = readSafeOwnProp(sanitizedQrUrl, 'safeHandoffUrl');
  return isValidHttpHandoffUrl(safeHandoffUrl, true) ? safeHandoffUrl : null;
}

export function dispatchQrHandoff(
  sanitizedQrUrl: SanitizedOriginQrUrl | null | undefined,
  onInspectUrl: (queryOrUrl: string) => void,
  safeToInspect = true
): boolean {
  const targetUrl = resolveSafeQrHandoffUrl(sanitizedQrUrl, safeToInspect);
  if (!targetUrl || typeof onInspectUrl !== 'function') {
    return false;
  }
  try {
    onInspectUrl(targetUrl);
    return true;
  } catch {
    return false;
  }
}

function normalizeOriginHistoryEntries(
  raw: unknown
): readonly OriginHistoryEntry[] | null {
  if (!safeIsArray(raw)) return null;
  const entries: OriginHistoryEntry[] = [];
  const seen = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_SAFE_HISTORY_ENTRIES, (item) => {
    if (!isPlainRecord(item)) return;
    const code = readSafeOwnProp(item, 'code');
    const displayLabel = readSafeOwnProp(item, 'displayLabel');
    const kind = readSafeOwnProp(item, 'kind');
    const checkedAt = readSafeOwnProp(item, 'checkedAt');
    if (
      typeof code !== 'string' ||
      !code.trim() ||
      typeof displayLabel !== 'string' ||
      !displayLabel.trim() ||
      typeof kind !== 'string' ||
      !VALID_HISTORY_KINDS.has(kind as OriginHistoryKind) ||
      typeof checkedAt !== 'number' ||
      !Number.isFinite(checkedAt) ||
      checkedAt <= 0 ||
      seen.has(code)
    ) {
      return;
    }
    seen.add(code);
    entries.push({
      code,
      displayLabel,
      kind: kind as OriginHistoryKind,
      checkedAt,
    });
  });
  return entries;
}

export function safeReadOriginHistory(
  readFn: () => readonly OriginHistoryEntry[] = readOriginHistory
): readonly OriginHistoryEntry[] {
  try {
    return normalizeOriginHistoryEntries(readFn()) ?? [];
  } catch {
    return [];
  }
}

export function safeRecordOriginHistory(
  verification: OriginVerificationResult,
  fallbackEntries: readonly OriginHistoryEntry[] = [],
  recordFn: (
    result: OriginVerificationResult
  ) => readonly OriginHistoryEntry[] = recordOriginHistory
): readonly OriginHistoryEntry[] {
  try {
    return (
      normalizeOriginHistoryEntries(recordFn(verification)) ?? fallbackEntries
    );
  } catch {
    return fallbackEntries;
  }
}

export function safeClearOriginHistory(
  clearFn: () => void = clearOriginHistory
): boolean {
  try {
    clearFn();
    return true;
  } catch {
    return false;
  }
}

export function resolveHistoryEntryVerification(
  entry: unknown,
  verifyFn: (raw: string) => OriginVerificationResult | null = verifyOriginCode
): OriginVerificationResult | null {
  if (!isPlainRecord(entry)) return null;
  const rawCode = readSafeOwnProp(entry, 'code');
  if (typeof rawCode !== 'string') return null;
  const cleanCode = sanitizeOriginInput(
    sliceUtf16Safe(rawCode, MAX_DECODED_ORIGIN_PAYLOAD_LENGTH)
  );
  if (!cleanCode) return null;
  try {
    const verified = verifyFn(cleanCode);
    return isValidOriginVerificationResult(verified) ? verified : null;
  } catch {
    return null;
  }
}

export function sanitizeQuickSearchName(raw: unknown): string {
  return sanitizeInlineText(raw, MAX_QUICK_SEARCH_NAME_LENGTH, true);
}

export function submitQuickSearchName(
  rawName: unknown,
  onInspectUrl: (queryOrUrl: string) => void
): string | null {
  const sanitized = sanitizeQuickSearchName(rawName);
  if (!sanitized || typeof onInspectUrl !== 'function') {
    return null;
  }
  try {
    onInspectUrl(sanitized);
    return sanitized;
  } catch {
    return null;
  }
}

export function resetFileInputValueSafe(
  target: { value?: string } | null | undefined
): void {
  if (!target || typeof target !== 'object') return;
  try {
    target.value = '';
  } catch {
    // Ignore read-only or synthetic file input reset errors.
  }
}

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
  const [localOverride, setLocalOverride] =
    useState<LocalVerificationOverride | null>(null);
  const [historyEntries, setHistoryEntries] = useState<
    readonly OriginHistoryEntry[]
  >([]);
  const historyEntriesRef = useRef<readonly OriginHistoryEntry[]>([]);
  const [imageDecoding, setImageDecoding] = useState(false);
  const [imageStatus, setImageStatus] = useState<ImageUploadStatus | null>(
    null
  );
  const [isDragActive, setIsDragActive] = useState(false);
  const isMountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const lookupSeqRef = useRef(0);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const imageDecodeSeqRef = useRef(0);
  const latestVerificationRef = useRef(verification);

  const isLocalOverrideActive =
    localOverride !== null && localOverride.baseProp === verification;
  const activeVerification = isLocalOverrideActive
    ? localOverride.result
    : verification;
  const activeSource = isLocalOverrideActive ? localOverride.source : 'prop';

  const gs1DigitalLink = useMemo(() => {
    if (activeVerification?.kind !== 'qr_url') return null;
    try {
      return parseGs1DigitalLink(activeVerification.normalizedUrl);
    } catch {
      return null;
    }
  }, [activeVerification]);

  const sanitizedQrUrl = useMemo(
    () =>
      activeVerification?.kind === 'qr_url'
        ? safeSanitizeOriginQrUrl(activeVerification.normalizedUrl)
        : null,
    [activeVerification]
  );

  const safeQrHandoffUrl = useMemo(
    () =>
      activeVerification?.kind === 'qr_url'
        ? resolveSafeQrHandoffUrl(
            sanitizedQrUrl,
            activeVerification.safeToInspect
          )
        : null,
    [activeVerification, sanitizedQrUrl]
  );

  const standaloneGtin14 = useMemo(() => {
    if (
      activeVerification?.kind !== 'qr_text' ||
      activeVerification.subtype !== 'plain_text'
    ) {
      return null;
    }
    try {
      return parseStandaloneGtin14(activeVerification.rawInput);
    } catch {
      return null;
    }
  }, [activeVerification]);

  const catalogLookupGtin = useMemo(() => {
    try {
      return extractCatalogLookupGtin(activeVerification, gs1DigitalLink);
    } catch {
      return null;
    }
  }, [activeVerification, gs1DigitalLink]);

  useEffect(() => {
    isMountedRef.current = true;
    const initialHistory = safeReadOriginHistory();
    historyEntriesRef.current = initialHistory;
    setHistoryEntries(initialHistory);
    return () => {
      isMountedRef.current = false;
      imageDecodeSeqRef.current += 1;
      lookupSeqRef.current += 1;
      safeAbortController(abortRef.current);
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    latestVerificationRef.current = verification;
    imageDecodeSeqRef.current += 1;
    setImageDecoding(false);
    setImageStatus(null);
    setIsDragActive(false);
    setLocalOverride(null);
  }, [verification]);

  useEffect(() => {
    if (!activeVerification || activeSource === 'history') return;
    const nextEntries = safeRecordOriginHistory(
      activeVerification,
      historyEntriesRef.current
    );
    historyEntriesRef.current = nextEntries;
    setHistoryEntries(nextEntries);
  }, [activeVerification, activeSource]);

  useEffect(() => {
    const { cancel } = startOriginCatalogLookup({
      gtin: catalogLookupGtin,
      abortRef,
      isMountedRef,
      lookupSeqRef,
      setCatalogLookup,
    });
    return cancel;
  }, [catalogLookupGtin]);

  const handleQuickNameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    submitQuickSearchName(quickSearchName, onInspectUrl);
  };

  const handleImageFile = async (file: File | null | undefined) => {
    await runOriginImageUploadFlow({
      file,
      isMountedRef,
      imageDecodeSeqRef,
      latestVerificationRef,
      setImageDecoding,
      setImageStatus,
      setLocalOverride,
    });
  };

  const handleImageInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    let file: File | undefined;
    try {
      file = e?.target?.files?.[0];
    } catch {
      file = undefined;
    }
    resetFileInputValueSafe(e?.target);
    void handleImageFile(file);
  };

  const handleDropZoneDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!isDragActive) setIsDragActive(true);
  };

  const handleDropZoneDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    try {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setIsDragActive(false);
      }
    } catch {
      setIsDragActive(false);
    }
  };

  const handleDropZoneDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragActive(false);
    let file: File | undefined;
    try {
      file = e?.dataTransfer?.files?.[0];
    } catch {
      file = undefined;
    }
    void handleImageFile(file);
  };

  const handleSelectHistoryEntry = (entry: OriginHistoryEntry) => {
    const verified = resolveHistoryEntryVerification(entry);
    if (!verified) return;
    imageDecodeSeqRef.current += 1;
    setImageDecoding(false);
    setIsDragActive(false);
    setLocalOverride({
      baseProp: latestVerificationRef.current,
      source: 'history',
      result: verified,
    });
    setImageStatus(null);
  };

  const handleClearHistory = () => {
    safeClearOriginHistory();
    historyEntriesRef.current = [];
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

              {/* Rate catalog cross-check */}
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
                    : activeVerification.hostname}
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

              {activeVerification.safeToInspect && safeQrHandoffUrl && (
                <div>
                  <Button
                    type="button"
                    variant="primary"
                    size="default"
                    wrap
                    className="min-h-[44px] w-full sm:w-auto"
                    data-testid="origin-qr-handoff-btn"
                    onClick={() =>
                      dispatchQrHandoff(
                        sanitizedQrUrl,
                        onInspectUrl,
                        activeVerification.safeToInspect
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

              {/* Rate catalog cross-check */}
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

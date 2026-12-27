'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  isBusinessType,
  isBusinessVerificationStatus,
  type BusinessType,
  type BusinessVerificationStatus,
  type PublicBusinessProfile,
} from '@/lib/business-directory';
import {
  appendItem,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeInlineText,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  BUSINESS_LABELS_BY_LOCALE,
  normalizeBusinessUiLocale,
  type BusinessUiLocale,
} from './business-labels';
import {
  MAX_BUSINESS_DIRECTORY_QUERY_LENGTH,
  ROLE_FILTER_GROUPS,
  isBusinessDirectoryPathname,
  normalizeBusinessDirectoryUrlState,
  parseBusinessDirectoryUrlState,
  resolveRoleFilterGroupBusinessTypes,
  sanitizeBusinessDirectoryQuery,
  sanitizeBusinessDirectoryRoleGroup,
  syncBusinessDirectoryHistory,
  type BusinessDirectoryUrlState,
  type RoleFilterGroup,
  type RoleFilterGroupKey,
} from './business-directory-url';
import { BusinessIcon } from './BusinessIcon';
import BusinessLogoImage from './BusinessLogoImage';

export { ROLE_FILTER_GROUPS, type RoleFilterGroup, type RoleFilterGroupKey };

export interface BusinessDirectoryViewProps {
  readonly locale: string;
  readonly initialBusinesses: readonly PublicBusinessProfile[];
  readonly initialTotal: number;
  readonly initialQuery?: string;
  readonly initialRoleGroup?: RoleFilterGroupKey;
  readonly initialDegraded?: boolean;
}

export const MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES = 256 * 1024;
export const BUSINESS_DIRECTORY_FETCH_TIMEOUT_MS = 10_000;

const MAX_BUSINESS_DIRECTORY_FETCH_TIMEOUT_MS = 60_000;
const DEFAULT_BUSINESS_DIRECTORY_LIMIT = 36;
const MAX_CONTENT_TYPE_LENGTH = 512;
const MAX_CONTENT_LENGTH_HEADER_LENGTH = 64;
const MAX_BUSINESS_DIRECTORY_RESULTS = 500;
const MAX_BUSINESS_ROLES = 16;
const MAX_ADDITIONAL_DOMAINS = 32;
const MAX_INSPECTED_RECORD_KEYS = 256;
const MAX_SYNTHETIC_JSON_DEPTH = 32;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_JSON_READ = Symbol('aborted_json_read');
const INVALID_JSON_READ = Symbol('invalid_json_read');
const FETCH_ABORTED_OR_TIMED_OUT = Symbol(
  'business_directory_aborted_or_timed_out'
);
const TIMEOUT_ABORT_REASON = Symbol('business_directory_timeout_abort');

function noop(): void {}

function sanitizeBusinessDirectoryLimit(rawLimit: number | undefined): number {
  if (
    typeof rawLimit === 'number' &&
    Number.isFinite(rawLimit) &&
    rawLimit >= 1
  ) {
    return Math.min(Math.floor(rawLimit), MAX_BUSINESS_DIRECTORY_RESULTS);
  }
  return DEFAULT_BUSINESS_DIRECTORY_LIMIT;
}

function resolveBusinessDirectoryTimeoutMs(
  rawTimeoutMs: number | undefined
): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(
      Math.floor(rawTimeoutMs),
      MAX_BUSINESS_DIRECTORY_FETCH_TIMEOUT_MS
    );
  }
  return BUSINESS_DIRECTORY_FETCH_TIMEOUT_MS;
}

export function buildBusinessDirectoryApiUrl(
  query: string,
  group: RoleFilterGroupKey,
  limit = DEFAULT_BUSINESS_DIRECTORY_LIMIT
): string {
  const params = new URLSearchParams();
  const trimmed = sanitizeBusinessDirectoryQuery(query);
  if (trimmed) params.set('q', trimmed);
  const roles = resolveRoleFilterGroupBusinessTypes(group);
  for (const role of roles) {
    params.append('role', role);
  }
  params.set('limit', String(sanitizeBusinessDirectoryLimit(limit)));
  return `/api/v1/rate/businesses?${params.toString()}`;
}

function isWriteOnlyDescriptor(descriptor: PropertyDescriptor): boolean {
  const hasOwnValue = Object.hasOwn(descriptor, 'value');
  const hasOwnGetter =
    Object.hasOwn(descriptor, 'get') && typeof descriptor.get === 'function';
  return !hasOwnValue && !hasOwnGetter;
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    if (Object.hasOwn(value, '__proto__')) {
      return false;
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_INSPECTED_RECORD_KEYS) {
      return false;
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === undefined || key === '__proto__') {
        return false;
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || isWriteOnlyDescriptor(desc)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

type StrictOwnPropResult =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function readStrictOwnProp(
  obj: Record<string, unknown>,
  key: string
): StrictOwnPropResult {
  if (
    !isPlainRecord(obj) ||
    typeof key !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  ) {
    return { ok: false };
  }
  try {
    if (Object.hasOwn(obj, '__proto__')) {
      return { ok: false };
    }
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (descriptor === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyDescriptor(descriptor)) {
      return { ok: false };
    }
    const value = Object.hasOwn(descriptor, 'value')
      ? descriptor.value
      : descriptor.get!.call(obj);
    return { ok: true, present: true, value };
  } catch {
    return { ok: false };
  }
}

function readStrictPlainDenseArray(
  value: unknown,
  maxResultLen: number,
  options?: { readonly rejectOverMax?: boolean }
): readonly unknown[] | null {
  let isArr = false;
  try {
    isArr = Array.isArray(value);
  } catch {
    return null;
  }
  if (!isArr) {
    return null;
  }
  const arr = value as readonly unknown[];
  try {
    if (Object.getPrototypeOf(arr) !== Array.prototype) {
      return null;
    }
    if (Object.hasOwn(arr, '__proto__')) {
      return null;
    }
    const rawLen = arr.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_BUSINESS_DIRECTORY_RESULTS
    ) {
      return null;
    }
    if (options?.rejectOverMax && rawLen > maxResultLen) {
      return null;
    }
    const keys = Reflect.ownKeys(arr);
    if (
      keys.length < rawLen + 1 ||
      keys.length > rawLen + MAX_INSPECTED_RECORD_KEYS
    ) {
      return null;
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === undefined || key === '__proto__') {
        return null;
      }
      const desc = Object.getOwnPropertyDescriptor(arr, key);
      if (!desc || isWriteOnlyDescriptor(desc)) {
        return null;
      }
    }
    const outLen = Math.min(rawLen, maxResultLen);
    const out: unknown[] = [];
    for (let i = 0; i < rawLen; i += 1) {
      const desc = Object.getOwnPropertyDescriptor(arr, String(i));
      if (!desc || isWriteOnlyDescriptor(desc)) {
        return null;
      }
      if (i < outLen) {
        const entry = Object.hasOwn(desc, 'value')
          ? desc.value
          : desc.get!.call(arr);
        appendItem(out, entry);
      }
    }
    return out;
  } catch {
    return null;
  }
}

function isSignalAborted(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function abortControllerBestEffort(
  controller: AbortController | null | undefined,
  reason?: unknown
): void {
  if (!controller) return;
  try {
    if (reason !== undefined) {
      controller.abort(reason);
    } else {
      controller.abort();
    }
  } catch {
    // Ignore abort errors on custom or already-aborted controllers.
  }
}

export function isBusinessDirectoryJsonContentType(
  response: Pick<Response, 'headers'> | null | undefined
): boolean {
  if (
    response === null ||
    response === undefined ||
    typeof response !== 'object'
  ) {
    return false;
  }
  let raw: unknown;
  try {
    const headers = response.headers;
    if (!headers || typeof headers.get !== 'function') {
      return false;
    }
    raw = headers.get('content-type');
  } catch {
    return false;
  }
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mediaType);
}

function isBoundedContentLengthAllowed(
  response: Response,
  maxBytes: number
): boolean {
  let raw: unknown;
  try {
    const headers = response.headers;
    if (headers === null || headers === undefined) return true;
    if (typeof headers.get !== 'function') return false;
    raw = headers.get('content-length');
  } catch {
    return false;
  }
  if (raw === null || raw === undefined) return true;
  if (typeof raw !== 'string') return false;
  if (
    raw.length > MAX_CONTENT_LENGTH_HEADER_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

function countJsonStringUtf8BytesBounded(
  value: string,
  budget: number
): number {
  if (budget < 0 || value.length > budget) {
    return -1;
  }
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      if (
        code === 0x22 ||
        code === 0x5c ||
        code === 0x08 ||
        code === 0x0c ||
        code === 0x0a ||
        code === 0x0d ||
        code === 0x09
      ) {
        bytes += 2;
      } else if (code < 0x20) {
        bytes += 6;
      } else {
        bytes += 1;
      }
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < value.length &&
      value.charCodeAt(i + 1) >= 0xdc00 &&
      value.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i += 1;
    } else {
      bytes += code >= 0xd800 && code <= 0xdfff ? 6 : 3;
    }
    if (bytes > budget) {
      return -1;
    }
  }
  return bytes;
}

function isJsonValueWithinByteLimit(root: unknown, maxBytes: number): boolean {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    return false;
  }
  let used = 0;
  const active = new WeakSet<object>();
  const add = (n: number): boolean => {
    used += n;
    return used <= maxBytes;
  };

  const walk = (value: unknown, depth: number): boolean => {
    if (depth > MAX_SYNTHETIC_JSON_DEPTH) {
      return false;
    }
    if (value === null || value === undefined) {
      return add(4);
    }
    if (typeof value === 'boolean') {
      return add(value ? 4 : 5);
    }
    if (typeof value === 'number') {
      return add(Number.isFinite(value) ? String(value).length : 4);
    }
    if (typeof value === 'string') {
      if (!add(2)) return false;
      const strBytes = countJsonStringUtf8BytesBounded(value, maxBytes - used);
      if (strBytes < 0) return false;
      return add(strBytes);
    }
    if (typeof value !== 'object') {
      return false;
    }
    if (safeIsArray(value)) {
      if (active.has(value)) return false;
      active.add(value);
      try {
        if (
          Object.getPrototypeOf(value) !== Array.prototype ||
          Object.hasOwn(value, '__proto__')
        ) {
          return false;
        }
        const len = value.length;
        if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
          return false;
        }
        if (!add(2)) return false;
        if (len > 0 && used + len * 2 - 1 > maxBytes) {
          return false;
        }
        const ownKeys = Reflect.ownKeys(value);
        if (
          ownKeys.length < len + 1 ||
          ownKeys.length > len + MAX_INSPECTED_RECORD_KEYS
        ) {
          return false;
        }
        for (let k = 0; k < ownKeys.length; k += 1) {
          const ownKey = ownKeys[k];
          if (ownKey === undefined || ownKey === '__proto__') {
            return false;
          }
          const keyDesc = Object.getOwnPropertyDescriptor(value, ownKey);
          if (!keyDesc || isWriteOnlyDescriptor(keyDesc)) {
            return false;
          }
        }
        for (let i = 0; i < len; i += 1) {
          if (i > 0 && !add(1)) return false;
          const desc = Object.getOwnPropertyDescriptor(value, String(i));
          if (!desc || isWriteOnlyDescriptor(desc)) {
            return false;
          }
          const elem = Object.hasOwn(desc, 'value')
            ? desc.value
            : desc.get!.call(value);
          if (!walk(elem, depth + 1)) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      } finally {
        active.delete(value);
      }
    }
    if (!isStrictPlainRecord(value)) {
      return false;
    }
    if (active.has(value)) return false;
    active.add(value);
    try {
      if (!add(2)) return false;
      const names = Object.getOwnPropertyNames(value);
      let emitted = 0;
      for (let i = 0; i < names.length; i += 1) {
        const key = names[i]!;
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc || isWriteOnlyDescriptor(desc)) {
          return false;
        }
        if (desc.enumerable !== true) continue;
        const propVal = Object.hasOwn(desc, 'value')
          ? desc.value
          : desc.get!.call(value);
        if (propVal === undefined) continue;
        if (emitted > 0 && !add(1)) return false;
        if (!add(3)) return false;
        const keyBytes = countJsonStringUtf8BytesBounded(key, maxBytes - used);
        if (keyBytes < 0 || !add(keyBytes)) return false;
        if (!walk(propVal, depth + 1)) return false;
        emitted += 1;
      }
      return true;
    } catch {
      return false;
    } finally {
      active.delete(value);
    }
  };

  return walk(root, 0);
}

interface SafeBridgedAbortSignal {
  readonly signal: AbortSignal | undefined;
  readonly alreadyAborted: boolean;
  readonly cleanup: () => void;
}

function createSafeBridgedAbortSignal(
  externalSignal: AbortSignal | undefined
): SafeBridgedAbortSignal {
  if (!externalSignal) {
    return { signal: undefined, alreadyAborted: false, cleanup: noop };
  }
  if (isSignalAborted(externalSignal)) {
    return { signal: undefined, alreadyAborted: true, cleanup: noop };
  }
  const bridgeController = new AbortController();
  let attached = false;
  let cleanedUp = false;
  const onAbort = (): void => {
    abortControllerBestEffort(bridgeController);
  };
  try {
    externalSignal.addEventListener('abort', onAbort, { once: true });
    attached = true;
  } catch {
    abortControllerBestEffort(bridgeController);
    return { signal: undefined, alreadyAborted: true, cleanup: noop };
  }
  if (isSignalAborted(externalSignal)) {
    abortControllerBestEffort(bridgeController);
    try {
      externalSignal.removeEventListener('abort', onAbort);
    } catch {
      // Ignore cleanup errors on custom AbortSignal implementations.
    }
    return { signal: undefined, alreadyAborted: true, cleanup: noop };
  }
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (attached) {
      attached = false;
      try {
        externalSignal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore cleanup errors on custom AbortSignal implementations.
      }
    }
  };
  return {
    signal: bridgeController.signal,
    alreadyAborted: false,
    cleanup,
  };
}

async function raceWithAbortSignal<T>(
  work: () => Promise<T>,
  signal: AbortSignal | undefined,
  onAbortCleanup: () => void
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (isSignalAborted(signal)) {
    onAbortCleanup();
    return { aborted: true };
  }

  let onAbort: (() => void) | null = null;
  let abortPromise: Promise<typeof ABORTED_JSON_READ> | null = null;
  if (signal) {
    let listenerError = false;
    abortPromise = new Promise<typeof ABORTED_JSON_READ>((resolve) => {
      if (isSignalAborted(signal)) {
        onAbortCleanup();
        resolve(ABORTED_JSON_READ);
        return;
      }
      onAbort = () => {
        onAbortCleanup();
        resolve(ABORTED_JSON_READ);
      };
      try {
        signal.addEventListener('abort', onAbort, { once: true });
      } catch {
        listenerError = true;
        onAbort = null;
        onAbortCleanup();
        resolve(ABORTED_JSON_READ);
      }
    });
    if (listenerError || isSignalAborted(signal)) {
      if (onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore cleanup errors on custom AbortSignal implementations.
        }
        onAbort = null;
      }
      onAbortCleanup();
      return { aborted: true };
    }
  }

  try {
    const workPromise = Promise.resolve(work());
    if (abortPromise) {
      workPromise.then(noop, noop);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_JSON_READ || isSignalAborted(signal)) {
        onAbortCleanup();
        return { aborted: true };
      }
      return { aborted: false, value: raced };
    }
    const value = await workPromise;
    if (isSignalAborted(signal)) {
      onAbortCleanup();
      return { aborted: true };
    }
    return { aborted: false, value };
  } finally {
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore cleanup errors on custom AbortSignal implementations.
      }
    }
  }
}

function readRequiredNonEmptyOwnString(
  obj: Record<string, unknown>,
  key: string
): string | null {
  const prop = readStrictOwnProp(obj, key);
  if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
    return null;
  }
  if (
    HAS_CONTROL_CHAR_RE.test(prop.value) ||
    HAS_LONE_SURROGATE_RE.test(prop.value)
  ) {
    return null;
  }
  const trimmed = prop.value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readOptionalNullableOwnString(
  obj: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  const prop = readStrictOwnProp(obj, key);
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || typeof prop.value !== 'string') {
    return { ok: true, value: null };
  }
  return { ok: true, value: prop.value };
}

function readOptionalOwnString(
  obj: Record<string, unknown>,
  key: string,
  fallback: string
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  const prop = readStrictOwnProp(obj, key);
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || typeof prop.value !== 'string') {
    return { ok: true, value: fallback };
  }
  return { ok: true, value: prop.value };
}

function readOptionalOwnBusinessRoles(
  obj: Record<string, unknown>
):
  | { readonly ok: true; readonly value: readonly BusinessType[] }
  | { readonly ok: false } {
  const prop = readStrictOwnProp(obj, 'business_roles');
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || prop.value === null || prop.value === undefined) {
    return { ok: true, value: [] };
  }
  let isArr = false;
  try {
    isArr = Array.isArray(prop.value);
  } catch {
    return { ok: false };
  }
  if (!isArr) {
    return { ok: true, value: [] };
  }
  const entries = readStrictPlainDenseArray(prop.value, MAX_BUSINESS_ROLES);
  if (!entries) {
    return { ok: false };
  }
  const roles: BusinessType[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (isBusinessType(entry)) {
      appendItem(roles, entry);
    }
  }
  return { ok: true, value: roles };
}

function readOptionalOwnAdditionalDomains(
  obj: Record<string, unknown>
):
  | { readonly ok: true; readonly value: readonly string[] }
  | { readonly ok: false } {
  const prop = readStrictOwnProp(obj, 'additional_domains');
  if (!prop.ok) {
    return { ok: false };
  }
  if (!prop.present || prop.value === null || prop.value === undefined) {
    return { ok: true, value: [] };
  }
  let isArr = false;
  try {
    isArr = Array.isArray(prop.value);
  } catch {
    return { ok: false };
  }
  if (!isArr) {
    return { ok: true, value: [] };
  }
  const entries = readStrictPlainDenseArray(prop.value, MAX_ADDITIONAL_DOMAINS);
  if (!entries) {
    return { ok: false };
  }
  const domains: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (typeof entry === 'string') {
      appendItem(domains, entry);
    }
  }
  return { ok: true, value: domains };
}

const MAX_BUSINESS_NAME_LENGTH = 512;

function readRequiredBusinessName(obj: Record<string, unknown>): string | null {
  const prop = readStrictOwnProp(obj, 'name');
  if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
    return null;
  }
  const cleaned = sanitizeInlineText(
    prop.value,
    MAX_BUSINESS_NAME_LENGTH,
    true
  );
  return cleaned.length > 0 ? cleaned : null;
}

function parsePublicBusinessProfileEntry(
  raw: unknown
): PublicBusinessProfile | null {
  if (!isStrictPlainRecord(raw)) {
    return null;
  }

  const id = readRequiredNonEmptyOwnString(raw, 'id');
  const slug = readRequiredNonEmptyOwnString(raw, 'slug');
  const name = readRequiredBusinessName(raw);
  if (!id || !slug || !name) {
    return null;
  }

  const legalName = readOptionalNullableOwnString(raw, 'legal_name');
  const primaryTypeProp = readStrictOwnProp(raw, 'primary_type');
  const businessRoles = readOptionalOwnBusinessRoles(raw);
  const countryCode = readOptionalOwnString(raw, 'country_code', 'VN');
  const websiteUrl = readOptionalNullableOwnString(raw, 'website_url');
  const primaryDomain = readOptionalNullableOwnString(raw, 'primary_domain');
  const additionalDomains = readOptionalOwnAdditionalDomains(raw);
  const logoUrl = readOptionalNullableOwnString(raw, 'logo_url');
  const description = readOptionalNullableOwnString(raw, 'description');
  const verificationStatusProp = readStrictOwnProp(raw, 'verification_status');
  const domainVerifiedAt = readOptionalNullableOwnString(
    raw,
    'domain_verified_at'
  );
  const verifiedAt = readOptionalNullableOwnString(raw, 'verified_at');
  const approvedListingCountProp = readStrictOwnProp(
    raw,
    'approved_listing_count'
  );
  const createdAt = readOptionalOwnString(raw, 'created_at', '');
  const updatedAt = readOptionalOwnString(raw, 'updated_at', '');

  if (
    !legalName.ok ||
    !primaryTypeProp.ok ||
    !businessRoles.ok ||
    !countryCode.ok ||
    !websiteUrl.ok ||
    !primaryDomain.ok ||
    !additionalDomains.ok ||
    !logoUrl.ok ||
    !description.ok ||
    !verificationStatusProp.ok ||
    !domainVerifiedAt.ok ||
    !verifiedAt.ok ||
    !approvedListingCountProp.ok ||
    !createdAt.ok ||
    !updatedAt.ok
  ) {
    return null;
  }

  const primaryType: BusinessType =
    primaryTypeProp.present && isBusinessType(primaryTypeProp.value)
      ? primaryTypeProp.value
      : 'other';

  const verificationStatus: BusinessVerificationStatus =
    verificationStatusProp.present &&
    isBusinessVerificationStatus(verificationStatusProp.value)
      ? verificationStatusProp.value
      : 'pending';

  const approvedListingCount =
    approvedListingCountProp.present &&
    typeof approvedListingCountProp.value === 'number' &&
    Number.isSafeInteger(approvedListingCountProp.value) &&
    approvedListingCountProp.value >= 0
      ? normalizeZero(approvedListingCountProp.value)
      : 0;

  return {
    id,
    slug,
    name,
    legal_name: legalName.value,
    primary_type: primaryType,
    business_roles: businessRoles.value,
    country_code: countryCode.value,
    website_url: websiteUrl.value,
    primary_domain: primaryDomain.value,
    additional_domains: additionalDomains.value,
    logo_url: logoUrl.value,
    description: description.value,
    verification_status: verificationStatus,
    domain_verified_at: domainVerifiedAt.value,
    verified_at: verifiedAt.value,
    approved_listing_count: approvedListingCount,
    created_at: createdAt.value,
    updated_at: updatedAt.value,
  };
}

export interface ParsedBusinessDirectoryEnvelope {
  readonly businesses: readonly PublicBusinessProfile[];
  readonly total: number;
  readonly degraded?: boolean;
}

export function parseBusinessDirectoryEnvelope(
  raw: unknown
): ParsedBusinessDirectoryEnvelope | null {
  if (!isStrictPlainRecord(raw)) {
    return null;
  }

  const okProp = readStrictOwnProp(raw, 'ok');
  if (!okProp.ok || !okProp.present || okProp.value !== true) {
    return null;
  }

  const dataProp = readStrictOwnProp(raw, 'data');
  if (
    !dataProp.ok ||
    !dataProp.present ||
    !isStrictPlainRecord(dataProp.value)
  ) {
    return null;
  }
  const data = dataProp.value;

  const businessesProp = readStrictOwnProp(data, 'businesses');
  if (!businessesProp.ok || !businessesProp.present) {
    return null;
  }
  const rawBusinesses = readStrictPlainDenseArray(
    businessesProp.value,
    MAX_BUSINESS_DIRECTORY_RESULTS,
    { rejectOverMax: true }
  );
  if (!rawBusinesses) {
    return null;
  }

  const businesses: PublicBusinessProfile[] = [];
  for (let i = 0; i < rawBusinesses.length; i += 1) {
    const parsedEntry = parsePublicBusinessProfileEntry(rawBusinesses[i]);
    if (!parsedEntry) {
      return null;
    }
    appendItem(businesses, parsedEntry);
  }

  const totalProp = readStrictOwnProp(data, 'total');
  if (!totalProp.ok) {
    return null;
  }

  let total: number;
  if (!totalProp.present) {
    total = businesses.length;
  } else {
    if (
      typeof totalProp.value !== 'number' ||
      !Number.isSafeInteger(totalProp.value) ||
      totalProp.value < businesses.length
    ) {
      return null;
    }
    total = normalizeZero(totalProp.value);
  }

  const degradedProp = readStrictOwnProp(data, 'degraded');
  if (!degradedProp.ok) {
    return null;
  }

  let degraded: boolean | undefined;
  if (degradedProp.present) {
    if (typeof degradedProp.value !== 'boolean') {
      return null;
    }
    degraded = degradedProp.value;
  }

  return degraded !== undefined
    ? { businesses, total, degraded }
    : { businesses, total };
}

async function readJsonPayloadOrCancel(
  response: Response,
  signal: AbortSignal | undefined,
  shouldAbort: () => boolean
): Promise<unknown> {
  let bodyCancelled = false;
  const cancelOnce = (): void => {
    if (bodyCancelled) return;
    bodyCancelled = true;
    cancelUnreadResponseBody(response);
  };

  if (shouldAbort() || isSignalAborted(signal)) {
    cancelOnce();
    return ABORTED_JSON_READ;
  }

  if (
    !isBoundedContentLengthAllowed(
      response,
      MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES
    )
  ) {
    cancelOnce();
    return INVALID_JSON_READ;
  }

  try {
    if ((response as { readonly bodyUsed?: unknown }).bodyUsed === true) {
      cancelOnce();
      return INVALID_JSON_READ;
    }
  } catch {
    cancelOnce();
    return shouldAbort() || isSignalAborted(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }

  let bodyIsNullish = false;
  let hasStreamBody = false;
  try {
    const body = response.body;
    bodyIsNullish = body === null || body === undefined;
    if (!bodyIsNullish) {
      if (typeof body !== 'object') {
        cancelOnce();
        return INVALID_JSON_READ;
      }
      if ((body as { readonly locked?: unknown }).locked === true) {
        cancelOnce();
        return INVALID_JSON_READ;
      }
      const rawGetReader = (body as { readonly getReader?: unknown }).getReader;
      if (rawGetReader !== undefined && typeof rawGetReader !== 'function') {
        cancelOnce();
        return INVALID_JSON_READ;
      }
      hasStreamBody = typeof rawGetReader === 'function';
    }
  } catch {
    cancelOnce();
    return shouldAbort() || isSignalAborted(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }

  let textFn: unknown;
  try {
    textFn = (response as { readonly text?: unknown }).text;
  } catch {
    cancelOnce();
    return shouldAbort() || isSignalAborted(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }
  const hasTextMethod = typeof textFn === 'function';

  if (hasStreamBody || (bodyIsNullish && hasTextMethod)) {
    const bridged = createSafeBridgedAbortSignal(signal);
    if (bridged.alreadyAborted || shouldAbort()) {
      bridged.cleanup();
      cancelOnce();
      return ABORTED_JSON_READ;
    }
    let bounded: Awaited<ReturnType<typeof readBoundedJsonResponse>>;
    try {
      bounded = await readBoundedJsonResponse(
        response,
        MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES,
        bridged.signal
      );
    } catch {
      cancelOnce();
      return shouldAbort() || isSignalAborted(signal)
        ? ABORTED_JSON_READ
        : INVALID_JSON_READ;
    } finally {
      bridged.cleanup();
    }
    if (!bounded.ok) {
      return bounded.aborted || shouldAbort() || isSignalAborted(signal)
        ? ABORTED_JSON_READ
        : INVALID_JSON_READ;
    }
    if (shouldAbort() || isSignalAborted(signal)) {
      return ABORTED_JSON_READ;
    }
    return bounded.value;
  }

  if (hasTextMethod) {
    try {
      const raced = await raceWithAbortSignal(
        () => (textFn as (this: Response) => Promise<unknown>).call(response),
        signal,
        cancelOnce
      );
      if (raced.aborted || shouldAbort() || isSignalAborted(signal)) {
        cancelOnce();
        return ABORTED_JSON_READ;
      }
      if (typeof raced.value !== 'string') {
        cancelOnce();
        return INVALID_JSON_READ;
      }
      const rawText = raced.value;
      if (
        rawText.length > MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES ||
        new TextEncoder().encode(rawText).byteLength >
          MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES
      ) {
        cancelOnce();
        return INVALID_JSON_READ;
      }
      return JSON.parse(rawText) as unknown;
    } catch {
      cancelOnce();
      return shouldAbort() || isSignalAborted(signal)
        ? ABORTED_JSON_READ
        : INVALID_JSON_READ;
    }
  }

  let jsonFn: unknown;
  try {
    jsonFn = (response as { readonly json?: unknown }).json;
  } catch {
    cancelOnce();
    return shouldAbort() || isSignalAborted(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }
  if (typeof jsonFn !== 'function') {
    cancelOnce();
    return INVALID_JSON_READ;
  }

  try {
    const raced = await raceWithAbortSignal(
      () => (jsonFn as (this: Response) => Promise<unknown>).call(response),
      signal,
      cancelOnce
    );
    if (raced.aborted || shouldAbort() || isSignalAborted(signal)) {
      cancelOnce();
      return ABORTED_JSON_READ;
    }
    if (
      !isJsonValueWithinByteLimit(
        raced.value,
        MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES
      )
    ) {
      cancelOnce();
      return INVALID_JSON_READ;
    }
    return raced.value;
  } catch {
    cancelOnce();
    return shouldAbort() || isSignalAborted(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }
}

export type BusinessDirectoryFetchResult =
  | {
      readonly ok: true;
      readonly businesses: readonly PublicBusinessProfile[];
      readonly total: number;
    }
  | { readonly ok: false; readonly aborted?: boolean };

export async function requestBusinessDirectory(
  query: string,
  group: RoleFilterGroupKey,
  limit = DEFAULT_BUSINESS_DIRECTORY_LIMIT,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
  timeoutMs?: number
): Promise<BusinessDirectoryFetchResult> {
  if (isSignalAborted(signal)) {
    return { ok: false, aborted: true };
  }

  let activeFetch: unknown;
  try {
    activeFetch =
      fetchImpl !== undefined
        ? fetchImpl
        : typeof fetch === 'function'
          ? fetch
          : undefined;
  } catch {
    return { ok: false };
  }
  if (typeof activeFetch !== 'function') {
    return { ok: false };
  }

  const url = buildBusinessDirectoryApiUrl(query, group, limit);
  const resolvedTimeoutMs = resolveBusinessDirectoryTimeoutMs(timeoutMs);
  const requestController = new AbortController();
  let timedOut = false;
  let cleanedUp = false;
  let fetchRaceEnded = false;
  let responseClaimed = false;
  let responseCancelled = false;
  let capturedRes: Response | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let onCallerAbort: (() => void) | null = null;

  let resolveRace!: (value: typeof FETCH_ABORTED_OR_TIMED_OUT) => void;
  const racePromise = new Promise<typeof FETCH_ABORTED_OR_TIMED_OUT>(
    (resolve) => {
      resolveRace = resolve;
    }
  );

  const cancelResponseOnce = (res: Response | null | undefined): void => {
    if (responseCancelled || !res) return;
    responseCancelled = true;
    cancelUnreadResponseBody(res);
  };

  const clearTimer = (): void => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimer();
    if (signal && onCallerAbort) {
      const listener = onCallerAbort;
      onCallerAbort = null;
      try {
        signal.removeEventListener('abort', listener);
      } catch {
        // Ignore teardown failures on custom AbortSignal implementations.
      }
    }
  };

  if (signal) {
    onCallerAbort = () => {
      clearTimer();
      abortControllerBestEffort(requestController);
      resolveRace(FETCH_ABORTED_OR_TIMED_OUT);
    };
    try {
      signal.addEventListener('abort', onCallerAbort, { once: true });
    } catch {
      onCallerAbort = null;
      abortControllerBestEffort(requestController);
      cleanup();
      return { ok: false, aborted: true };
    }
    if (isSignalAborted(signal)) {
      abortControllerBestEffort(requestController);
      cleanup();
      return { ok: false, aborted: true };
    }
  }

  timerId = setTimeout(() => {
    timerId = null;
    if (cleanedUp) {
      return;
    }
    if (!isSignalAborted(signal)) {
      timedOut = true;
      abortControllerBestEffort(requestController, TIMEOUT_ABORT_REASON);
    } else {
      abortControllerBestEffort(requestController);
    }
    resolveRace(FETCH_ABORTED_OR_TIMED_OUT);
  }, resolvedTimeoutMs);

  try {
    let response: Response;
    try {
      const fetchPromise = Promise.resolve(
        (activeFetch as typeof fetch)(url, {
          method: 'GET',
          cache: 'no-store',
          redirect: 'error',
          signal: requestController.signal,
        })
      );
      fetchPromise.then((resolvedRes) => {
        capturedRes = resolvedRes;
        if (
          !responseClaimed &&
          (fetchRaceEnded || timedOut || isSignalAborted(signal))
        ) {
          cancelResponseOnce(resolvedRes);
        }
      }, noop);

      const raced = await Promise.race([fetchPromise, racePromise]);
      if (raced === FETCH_ABORTED_OR_TIMED_OUT) {
        fetchRaceEnded = true;
        cancelResponseOnce(capturedRes);
        return isSignalAborted(signal)
          ? { ok: false, aborted: true }
          : { ok: false };
      }
      response = raced;
      responseClaimed = true;
    } catch {
      cancelResponseOnce(capturedRes);
      return isSignalAborted(signal)
        ? { ok: false, aborted: true }
        : { ok: false };
    }

    if (isSignalAborted(signal)) {
      cancelResponseOnce(response);
      return { ok: false, aborted: true };
    }
    if (timedOut) {
      cancelResponseOnce(response);
      return { ok: false };
    }

    if (
      response === null ||
      response === undefined ||
      typeof response !== 'object'
    ) {
      return { ok: false };
    }

    let isOk = false;
    let rawStatus: unknown = 0;
    let rawType: unknown;
    try {
      Object.getPrototypeOf(response);
      isOk = response.ok === true;
      rawStatus = response.status;
      rawType = (response as { readonly type?: unknown }).type;
    } catch {
      cancelResponseOnce(response);
      return isSignalAborted(signal)
        ? { ok: false, aborted: true }
        : { ok: false };
    }

    if (
      rawType !== undefined &&
      (typeof rawType !== 'string' ||
        (rawType !== 'basic' && rawType !== 'cors' && rawType !== 'default'))
    ) {
      cancelResponseOnce(response);
      return { ok: false };
    }

    if (
      !isOk ||
      typeof rawStatus !== 'number' ||
      Object.is(rawStatus, -0) ||
      !Number.isInteger(rawStatus) ||
      rawStatus < 200 ||
      rawStatus >= 300 ||
      rawStatus === 204 ||
      rawStatus === 205 ||
      !isBusinessDirectoryJsonContentType(response)
    ) {
      cancelResponseOnce(response);
      return { ok: false };
    }

    const rawJson = await readJsonPayloadOrCancel(
      response,
      requestController.signal,
      () => isSignalAborted(signal) || timedOut
    );
    if (isSignalAborted(signal)) {
      return { ok: false, aborted: true };
    }
    if (
      timedOut ||
      rawJson === ABORTED_JSON_READ ||
      rawJson === INVALID_JSON_READ
    ) {
      return { ok: false };
    }

    const parsed = parseBusinessDirectoryEnvelope(rawJson);
    if (isSignalAborted(signal)) {
      return { ok: false, aborted: true };
    }
    if (timedOut || !parsed) {
      return { ok: false };
    }
    if (
      Object.hasOwn(parsed, 'degraded') &&
      parsed.degraded === true &&
      parsed.businesses.length === 0
    ) {
      return { ok: false };
    }

    return {
      ok: true,
      businesses: parsed.businesses,
      total: parsed.total,
    };
  } finally {
    cleanup();
  }
}

export interface BusinessDirectoryFetchControllerState {
  requestSeq: number;
  abortController: AbortController | null;
  pendingLiveSync: boolean;
}

export interface RunBusinessDirectoryFetchParams {
  readonly query: string;
  readonly group: RoleFilterGroupKey;
  readonly limit?: number;
  readonly errorLabel: string;
  readonly state: BusinessDirectoryFetchControllerState;
  readonly setLoading: (loading: boolean) => void;
  readonly setErrorMessage: (message: string | null) => void;
  readonly setBusinesses: (
    businesses: readonly PublicBusinessProfile[]
  ) => void;
  readonly setTotal: (total: number) => void;
  readonly requestImpl?: typeof requestBusinessDirectory;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export async function runBusinessDirectoryFetch(
  params: RunBusinessDirectoryFetchParams
): Promise<void> {
  const {
    query,
    group,
    limit = DEFAULT_BUSINESS_DIRECTORY_LIMIT,
    errorLabel,
    state,
    setLoading,
    setErrorMessage,
    setBusinesses,
    setTotal,
    requestImpl = requestBusinessDirectory,
    fetchImpl,
    timeoutMs,
  } = params;

  const requestSeq = ++state.requestSeq;
  abortControllerBestEffort(state.abortController);
  const controller =
    typeof AbortController !== 'undefined' ? new AbortController() : null;
  state.abortController = controller;

  setLoading(true);
  setErrorMessage(null);
  try {
    const result =
      timeoutMs !== undefined
        ? await requestImpl(
            query,
            group,
            limit,
            controller?.signal,
            fetchImpl,
            timeoutMs
          )
        : await requestImpl(query, group, limit, controller?.signal, fetchImpl);
    if (
      requestSeq !== state.requestSeq ||
      isSignalAborted(controller?.signal)
    ) {
      return;
    }
    if (!result || typeof result !== 'object' || result.ok !== true) {
      state.pendingLiveSync = false;
      setErrorMessage(errorLabel);
      return;
    }
    state.pendingLiveSync = false;
    setBusinesses(result.businesses);
    setTotal(result.total);
  } catch {
    if (
      requestSeq !== state.requestSeq ||
      isSignalAborted(controller?.signal)
    ) {
      return;
    }
    state.pendingLiveSync = false;
    setErrorMessage(errorLabel);
  } finally {
    if (state.abortController === controller) {
      state.abortController = null;
    }
    if (
      requestSeq === state.requestSeq &&
      !isSignalAborted(controller?.signal)
    ) {
      setLoading(false);
    }
  }
}

interface DirectoryCopy {
  readonly eyebrow: string;
  readonly title: string;
  readonly subtitle: string;
  readonly searchLabel: string;
  readonly searchPlaceholder: string;
  readonly searchSubmit: string;
  readonly clearSearchAria: string;
  readonly ownerCtaTitle: string;
  readonly ownerCtaDescription: string;
  readonly ownerCtaButton: string;
  readonly verifiedBadge: string;
  readonly domainVerifiedBadge: string;
  readonly relatedListingsCount: (n: number) => string;
  readonly viewProfileCta: string;
  readonly viewProfileCtaAria: (name: string) => string;
  readonly resultsSummary: (shown: number, total: number) => string;
  readonly loadingLabel: string;
  readonly errorLabel: string;
  readonly retryLabel: string;
  readonly emptyTitle: string;
  readonly emptyDescription: string;
  readonly emptyCta: string;
  readonly filterLabels: Record<RoleFilterGroupKey, string>;
}

const COPY_BY_LOCALE: Record<BusinessUiLocale, DirectoryCopy> = {
  vi: {
    eyebrow: 'Danh bạ Doanh nghiệp xác minh',
    title: 'Danh bạ Doanh nghiệp trên Rate - Nhận diện chính thức qua Website',
    subtitle:
      'Tra cứu doanh nghiệp bằng tên miền website hoặc tên thương hiệu. Mỗi hồ sơ đã xác minh hiển thị rõ vai trò (hãng sản xuất, đại lý, nhà bán lẻ, nhà cung cấp dịch vụ, đơn vị vận hành) và các sản phẩm, dịch vụ, địa điểm liên kết.',
    searchLabel: 'Tìm theo tên miền website hoặc tên doanh nghiệp',
    searchPlaceholder: 'Ví dụ: cellphones.com.vn, fptshop.com.vn, VinFast...',
    searchSubmit: 'Tìm kiếm',
    clearSearchAria: 'Xóa từ khóa tìm kiếm',
    ownerCtaTitle: 'Bạn là chủ doanh nghiệp?',
    ownerCtaDescription:
      'Đăng ký hồ sơ chính thức gắn tên miền website, quản lý nhiều sản phẩm, dịch vụ, địa điểm và phản hồi đánh giá khách hàng ngay trên Rate.',
    ownerCtaButton: 'Đăng ký & quản lý listing',
    verifiedBadge: 'Đã xác minh',
    domainVerifiedBadge: 'Tên miền chính chủ',
    relatedListingsCount: (n) => `${n} mục liên kết`,
    viewProfileCta: 'Xem hồ sơ & mục liên kết',
    viewProfileCtaAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `Xem hồ sơ & mục liên kết của ${trimmed}`
        : 'Xem hồ sơ & mục liên kết';
    },
    resultsSummary: (shown, total) =>
      `Đang hiển thị ${shown} trên ${total} doanh nghiệp đã xác minh`,
    loadingLabel: 'Đang tải danh bạ doanh nghiệp...',
    errorLabel:
      'Không thể tải danh sách doanh nghiệp lúc này. Vui lòng thử lại.',
    retryLabel: 'Thử lại',
    emptyTitle: 'Chưa tìm thấy doanh nghiệp đã xác minh phù hợp',
    emptyDescription:
      'Thử tìm với tên miền khác, bỏ bộ lọc vai trò hoặc đăng ký hồ sơ doanh nghiệp của bạn để xuất hiện trong danh bạ chính thức.',
    emptyCta: 'Đăng ký hồ sơ Doanh nghiệp',
    filterLabels: {
      all: 'Tất cả',
      manufacturer_brand: 'Nhà sản xuất & Thương hiệu',
      seller_distributor: 'Nhà bán lẻ & Đại lý',
      service_provider: 'Nhà cung cấp dịch vụ',
      place_operator: 'Địa điểm & Chuỗi',
      developer_contractor: 'Chủ đầu tư & Nhà thầu',
    },
  },
  en: {
    eyebrow: 'Verified Business Directory',
    title: 'Rate Business Directory - Official Website-Anchored Identity',
    subtitle:
      'Look up verified businesses by their official website domain or brand name. Each verified profile shows its roles (manufacturer, brand, seller, distributor, service provider, venue operator) and approved related items and listings.',
    searchLabel: 'Search by website domain or business name',
    searchPlaceholder: 'e.g. cellphones.com.vn, fptshop.com.vn, VinFast...',
    searchSubmit: 'Search',
    clearSearchAria: 'Clear search query',
    ownerCtaTitle: 'Are you a business owner?',
    ownerCtaDescription:
      'Register your website-anchored business profile, manage multiple products, services, or venues, and reply officially to customer reviews on Rate.',
    ownerCtaButton: 'Register & manage listings',
    verifiedBadge: 'Verified',
    domainVerifiedBadge: 'Domain Verified',
    relatedListingsCount: (n) =>
      n === 1 ? '1 related listing' : `${n} related listings`,
    viewProfileCta: 'View profile & related items',
    viewProfileCtaAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `View profile & related items for ${trimmed}`
        : 'View profile & related items';
    },
    resultsSummary: (shown, total) =>
      `Showing ${shown} of ${total} verified businesses`,
    loadingLabel: 'Loading verified businesses...',
    errorLabel: 'Could not load businesses right now. Please try again.',
    retryLabel: 'Try again',
    emptyTitle: 'No verified businesses match your filter yet',
    emptyDescription:
      'Try another website domain, clear your role filter, or register your business to join the verified directory.',
    emptyCta: 'Register Your Business',
    filterLabels: {
      all: 'All',
      manufacturer_brand: 'Manufacturers & Brands',
      seller_distributor: 'Sellers & Distributors',
      service_provider: 'Service Providers',
      place_operator: 'Places & Chains',
      developer_contractor: 'Developers & Contractors',
    },
  },
};

export default function BusinessDirectoryView({
  locale,
  initialBusinesses,
  initialTotal,
  initialQuery = '',
  initialRoleGroup = 'all',
  initialDegraded = false,
}: BusinessDirectoryViewProps) {
  const lang = normalizeBusinessUiLocale(locale);
  const copy = COPY_BY_LOCALE[lang];
  const labels = BUSINESS_LABELS_BY_LOCALE[lang];
  const searchInputId = useId();

  const initialUrlState = normalizeBusinessDirectoryUrlState({
    q: initialQuery,
    role: initialRoleGroup,
  });
  const normalizedInitialDegraded = initialDegraded === true;

  const [query, setQuery] = useState(initialUrlState.q);
  const [activeGroup, setActiveGroup] = useState<RoleFilterGroupKey>(
    initialUrlState.role
  );
  const [businesses, setBusinesses] =
    useState<readonly PublicBusinessProfile[]>(initialBusinesses);
  const [total, setTotal] = useState(initialTotal);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(
    normalizedInitialDegraded && initialBusinesses.length === 0
      ? copy.errorLabel
      : null
  );
  const fetchStateRef = useRef<BusinessDirectoryFetchControllerState>({
    requestSeq: 0,
    abortController: null,
    pendingLiveSync: false,
  });
  const committedStateRef = useRef<BusinessDirectoryUrlState>(initialUrlState);
  const prevInitialPropsRef = useRef({
    q: initialUrlState.q,
    role: initialUrlState.role,
    businesses: initialBusinesses,
    total: initialTotal,
    degraded: normalizedInitialDegraded,
  });

  const syncUrlState = useCallback((nextState: BusinessDirectoryUrlState) => {
    if (typeof window === 'undefined') return;
    try {
      syncBusinessDirectoryHistory(window.location, window.history, nextState);
    } catch {
      // Ignore history errors in restricted browser environments.
    }
  }, []);

  const fetchBusinesses = useCallback(
    async (nextQuery: string, nextGroup: RoleFilterGroupKey) => {
      await runBusinessDirectoryFetch({
        query: nextQuery,
        group: nextGroup,
        errorLabel: copy.errorLabel,
        state: fetchStateRef.current,
        setLoading,
        setErrorMessage,
        setBusinesses,
        setTotal,
      });
    },
    [copy.errorLabel]
  );

  // Clean up any in-flight request on unmount and invalidate stale callbacks.
  useEffect(() => {
    const fetchState = fetchStateRef.current;
    return () => {
      fetchState.requestSeq += 1;
      fetchState.abortController?.abort();
      fetchState.abortController = null;
    };
  }, []);

  // Resync local state when Next.js delivers updated SSR props (e.g. Link navigation).
  useEffect(() => {
    const prev = prevInitialPropsRef.current;
    if (
      prev.q === initialUrlState.q &&
      prev.role === initialUrlState.role &&
      prev.businesses === initialBusinesses &&
      prev.total === initialTotal &&
      prev.degraded === normalizedInitialDegraded
    ) {
      return;
    }
    prevInitialPropsRef.current = {
      q: initialUrlState.q,
      role: initialUrlState.role,
      businesses: initialBusinesses,
      total: initialTotal,
      degraded: normalizedInitialDegraded,
    };
    fetchStateRef.current.requestSeq += 1;
    fetchStateRef.current.abortController?.abort();
    fetchStateRef.current.abortController = null;
    fetchStateRef.current.pendingLiveSync = false;
    const nextState: BusinessDirectoryUrlState = {
      q: initialUrlState.q,
      role: initialUrlState.role,
    };
    committedStateRef.current = nextState;
    setQuery(nextState.q);
    setActiveGroup(nextState.role);
    setBusinesses(initialBusinesses);
    setTotal(initialTotal);
    setLoading(false);
    setErrorMessage(
      normalizedInitialDegraded && initialBusinesses.length === 0
        ? copy.errorLabel
        : null
    );
    syncUrlState(nextState);
  }, [
    initialUrlState.q,
    initialUrlState.role,
    initialBusinesses,
    initialTotal,
    normalizedInitialDegraded,
    copy.errorLabel,
    syncUrlState,
  ]);

  // On mount, reconcile with live window.location.search (preserving replaceState
  // filters when Next.js Router Cache restores stale SSR props on Browser Back
  // from /businesses/[slug]), and otherwise canonicalize legacy/invalid params
  // without issuing a redundant fetch or touching clean default URLs.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      if (!isBusinessDirectoryPathname(window.location.pathname)) {
        return;
      }
      const liveState = parseBusinessDirectoryUrlState(window.location.search);
      const current = committedStateRef.current;
      if (
        liveState.q !== current.q ||
        liveState.role !== current.role ||
        fetchStateRef.current.pendingLiveSync
      ) {
        fetchStateRef.current.pendingLiveSync = true;
        committedStateRef.current = liveState;
        setQuery(liveState.q);
        setActiveGroup(liveState.role);
        syncUrlState(liveState);
        void fetchBusinesses(liveState.q, liveState.role);
        return;
      }
    } catch {
      // Fall back to canonicalizing SSR-committed state when location access is restricted.
    }
    syncUrlState(committedStateRef.current);
  }, [fetchBusinesses, syncUrlState]);

  // Keep controls and directory results synchronized on browser Back/Forward.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      try {
        if (!isBusinessDirectoryPathname(window.location.pathname)) {
          return;
        }
        const parsed = parseBusinessDirectoryUrlState(window.location.search);
        const current = committedStateRef.current;
        if (parsed.q === current.q && parsed.role === current.role) {
          return;
        }
        committedStateRef.current = parsed;
        setQuery(parsed.q);
        setActiveGroup(parsed.role);
        void fetchBusinesses(parsed.q, parsed.role);
      } catch {
        // Ignore restricted location access on popstate.
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [fetchBusinesses]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextQuery = sanitizeBusinessDirectoryQuery(query);
    const nextState: BusinessDirectoryUrlState = {
      q: nextQuery,
      role: activeGroup,
    };
    setQuery(nextQuery);
    committedStateRef.current = nextState;
    syncUrlState(nextState);
    void fetchBusinesses(nextQuery, activeGroup);
  };

  const handleSelectGroup = (nextGroup: RoleFilterGroupKey) => {
    const safeGroup = sanitizeBusinessDirectoryRoleGroup(nextGroup);
    const nextQuery = sanitizeBusinessDirectoryQuery(query);
    const nextState: BusinessDirectoryUrlState = {
      q: nextQuery,
      role: safeGroup,
    };
    setQuery(nextQuery);
    setActiveGroup(safeGroup);
    committedStateRef.current = nextState;
    syncUrlState(nextState);
    void fetchBusinesses(nextQuery, safeGroup);
  };

  const handleClearQuery = () => {
    const nextState: BusinessDirectoryUrlState = {
      q: '',
      role: activeGroup,
    };
    setQuery('');
    committedStateRef.current = nextState;
    syncUrlState(nextState);
    void fetchBusinesses('', activeGroup);
  };

  const handleRetry = () => {
    const current = committedStateRef.current;
    void fetchBusinesses(current.q, current.role);
  };

  const suppressEmptyOutageState =
    Boolean(errorMessage) && businesses.length === 0;

  return (
    <section
      className="mx-auto flex w-full max-w-[1160px] flex-col gap-[24px] px-[16px] py-[28px] sm:px-[24px]"
      data-testid="business-directory-view"
    >
      {/* Trustpilot-style Hero & Search */}
      <Card className="border-[1px] border-solid border-border-subtle">
        <CardContent className="flex flex-col gap-[20px] p-[20px] sm:p-[28px]">
          <div className="flex flex-col gap-[10px]">
            <div className="flex flex-wrap items-center gap-[8px]">
              <Badge variant="brand">
                <BusinessIcon name="patchCheck" aria-hidden="true" />
                <span>{copy.eyebrow}</span>
              </Badge>
            </div>
            <h1 className="m-[0px] text-[1.625rem] leading-[1.2] font-bold tracking-tight text-fg-primary sm:text-[2rem]">
              {copy.title}
            </h1>
            <p className="m-[0px] max-w-[78ch] text-[15px] leading-[1.6] text-fg-secondary">
              {copy.subtitle}
            </p>
          </div>

          <search aria-label={copy.searchLabel}>
            <form
              onSubmit={handleSubmit}
              className="flex flex-col gap-[10px] sm:flex-row sm:items-end"
              data-testid="business-directory-search-form"
            >
              <div className="flex flex-1 flex-col gap-[6px]">
                <label
                  htmlFor={searchInputId}
                  className="text-[13px] font-semibold text-fg-primary"
                >
                  {copy.searchLabel}
                </label>
                <div className="relative flex items-center">
                  <Input
                    id={searchInputId}
                    name="q"
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={copy.searchPlaceholder}
                    maxLength={MAX_BUSINESS_DIRECTORY_QUERY_LENGTH}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="search"
                    className="min-h-[44px] pr-[44px] sm:min-h-10 sm:pr-[40px]"
                    data-testid="business-directory-search-input"
                  />
                  {query.trim().length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearQuery}
                      aria-label={copy.clearSearchAria}
                      className="absolute right-[4px] inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-[6px] bg-[transparent] text-fg-secondary hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:right-[8px] sm:h-7 sm:w-7"
                    >
                      <BusinessIcon name="x" aria-hidden="true" size={18} />
                    </button>
                  )}
                </div>
              </div>
              <Button
                type="submit"
                variant="primary"
                disabled={loading}
                className="min-h-[44px] sm:min-h-10"
                data-testid="business-directory-search-submit"
              >
                <BusinessIcon name="search" aria-hidden="true" />
                <span>{copy.searchSubmit}</span>
              </Button>
            </form>
          </search>

          {/* Role filter pills */}
          <div
            className="flex flex-nowrap items-center gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
            role="group"
            aria-label={copy.eyebrow}
            data-testid="business-directory-role-filters"
          >
            {ROLE_FILTER_GROUPS.map((group) => {
              const active = activeGroup === group.key;
              return (
                <Button
                  key={group.key}
                  type="button"
                  size="sm"
                  variant={active ? 'primary' : 'outline'}
                  aria-pressed={active}
                  onClick={() => handleSelectGroup(group.key)}
                  className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                  data-testid={`business-role-filter-${group.key}`}
                >
                  {copy.filterLabels[group.key]}
                </Button>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* Prominent Business Owner CTA Banner */}
      <Card
        tone="elevated"
        className="border-[1px] border-solid border-border-strong"
        data-testid="business-owner-cta-card"
      >
        <CardContent className="flex flex-col items-start justify-between gap-[16px] p-[18px] sm:flex-row sm:items-center sm:p-[22px]">
          <div className="flex flex-col gap-[4px]">
            <div className="flex items-center gap-[8px] text-[15px] font-bold text-fg-primary">
              <BusinessIcon
                name="building"
                aria-hidden="true"
                className="text-ink-primary"
              />
              <span>{copy.ownerCtaTitle}</span>
            </div>
            <p className="m-[0px] max-w-[70ch] text-[13px] leading-[1.55] text-fg-secondary">
              {copy.ownerCtaDescription}
            </p>
          </div>
          <Button asChild variant="outline-primary" className="shrink-0">
            <IntentLink href="/business">
              <span>{copy.ownerCtaButton}</span>
              <BusinessIcon name="arrowRight" aria-hidden="true" />
            </IntentLink>
          </Button>
        </CardContent>
      </Card>

      {/* Results header */}
      {(loading || !suppressEmptyOutageState) && (
        <div className="flex flex-wrap items-center justify-between gap-[10px]">
          <p
            className="m-[0px] text-[13px] font-medium text-fg-secondary"
            role="status"
            aria-live="polite"
          >
            {loading
              ? copy.loadingLabel
              : copy.resultsSummary(businesses.length, total)}
          </p>
        </div>
      )}

      {errorMessage && (
        <Card tone="danger" role="alert" data-testid="business-directory-error">
          <CardContent className="flex flex-col items-start justify-between gap-[12px] p-[14px] sm:flex-row sm:items-center">
            <p className="m-[0px] text-[13px] font-medium text-status-bad-fg">
              {errorMessage}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={handleRetry}
              className="min-h-[44px] shrink-0 sm:min-h-9"
              data-testid="business-directory-retry"
            >
              <BusinessIcon name="arrowClockwise" aria-hidden="true" />
              <span>{copy.retryLabel}</span>
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Business Directory Grid or Empty State */}
      {businesses.length === 0 ? (
        suppressEmptyOutageState || loading ? null : (
          <Card
            className="border-[1px] border-solid border-border-subtle"
            data-testid="business-directory-empty"
          >
            <CardContent className="flex flex-col items-center gap-[12px] px-[20px] py-[40px] text-center">
              <BusinessIcon
                name="globe"
                aria-hidden="true"
                size={32}
                className="text-fg-muted"
              />
              <h2 className="m-[0px] text-[1.125rem] font-bold text-fg-primary">
                {copy.emptyTitle}
              </h2>
              <p className="m-[0px] max-w-[54ch] text-[14px] leading-[1.6] text-fg-secondary">
                {copy.emptyDescription}
              </p>
              <Button asChild variant="primary" className="mt-[4px]">
                <IntentLink href="/business">
                  <span>{copy.emptyCta}</span>
                  <BusinessIcon name="arrowRight" aria-hidden="true" />
                </IntentLink>
              </Button>
            </CardContent>
          </Card>
        )
      ) : (
        <div
          className="grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3"
          data-testid="business-directory-grid"
        >
          {businesses.map((biz, index) => {
            const logoLoading = index < 2 ? 'eager' : 'lazy';
            const cardContainmentClass =
              index >= 6
                ? '[@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_260px]'
                : '[@media_screen]:[contain:layout_style]';
            return (
              <Card
                key={biz.id}
                className={`flex flex-col border-[1px] border-solid border-border-subtle transition-colors hover:border-border-strong motion-reduce:transition-none ${cardContainmentClass}`}
                data-testid={`business-card-${biz.slug}`}
              >
                <CardContent className="flex flex-1 flex-col justify-between gap-[14px] p-[18px]">
                  <div className="flex flex-col gap-[10px]">
                    {/* Website Domain Anchor (Trustpilot identity factor) */}
                    <div className="flex flex-wrap items-center justify-between gap-[8px]">
                      <span className="inline-flex min-w-0 items-center gap-[6px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[10px] py-[5px] text-[13px] font-semibold text-fg-primary">
                        <BusinessIcon
                          name="globe"
                          aria-hidden="true"
                          className="shrink-0 text-ink-primary"
                        />
                        <span className="truncate">
                          {biz.primary_domain ?? biz.slug}
                        </span>
                      </span>
                      <Badge variant="success">
                        <BusinessIcon
                          name="checkCircleFill"
                          aria-hidden="true"
                        />
                        <span>
                          {biz.domain_verified_at
                            ? copy.domainVerifiedBadge
                            : copy.verifiedBadge}
                        </span>
                      </Badge>
                    </div>

                    {/* Business Name */}
                    <div className="flex items-start gap-[12px]">
                      <BusinessLogoImage
                        name={biz.name}
                        logoUrl={biz.logo_url}
                        size="md"
                        loading={logoLoading}
                        {...(index === 0
                          ? { fetchPriority: 'high' as const }
                          : {})}
                      />
                      <div className="min-w-0 flex-1">
                        <h2 className="m-[0px] text-[1.0625rem] leading-[1.3] font-bold text-fg-primary">
                          <IntentLink
                            href={`/businesses/${encodeURIComponent(biz.slug)}`}
                            className="rounded-[4px] text-fg-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                          >
                            {biz.name}
                          </IntentLink>
                        </h2>
                        <p className="mt-[2px] mb-[0px] text-[12px] font-medium text-fg-secondary">
                          {labels.businessTypes[biz.primary_type]}
                        </p>
                      </div>
                    </div>

                    {/* Hybrid multi-role badges */}
                    <div className="flex flex-wrap items-center gap-[6px]">
                      {biz.business_roles.map((role) => (
                        <Badge key={role} variant="secondary">
                          {labels.businessTypes[role]}
                        </Badge>
                      ))}
                    </div>

                    {biz.description && (
                      <p className="m-[0px] line-clamp-3 text-[13px] leading-[1.55] text-fg-secondary">
                        {biz.description}
                      </p>
                    )}
                  </div>

                  {/* Footer metrics & profile link */}
                  <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[12px]">
                    <span className="inline-flex items-center gap-[6px] text-[12px] font-semibold text-fg-secondary">
                      <BusinessIcon name="layers" aria-hidden="true" />
                      <span>
                        {copy.relatedListingsCount(biz.approved_listing_count)}
                      </span>
                    </span>
                    <IntentLink
                      href={`/businesses/${encodeURIComponent(biz.slug)}`}
                      aria-label={copy.viewProfileCtaAria(biz.name)}
                      className="inline-flex min-h-[44px] items-center gap-[5px] rounded-[4px] text-[13px] font-semibold text-ink-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px]"
                    >
                      <span>{copy.viewProfileCta}</span>
                      <BusinessIcon name="arrowRight" aria-hidden="true" />
                    </IntentLink>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </section>
  );
}

'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  RouteUiIcon,
  type RouteUiIconName,
} from '@/components/elementary/RouteUiIcon';
import { getBrowserSupabase } from '@/lib/supabase/browser';
import { PASSWORD_MIN_LENGTH } from '@/lib/constants';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

export type RateAuthMode =
  'login' | 'register' | 'forgot-password' | 'two-factor-auth';

interface RateAuthPortalProps {
  mode: RateAuthMode;
  locale?: string;
}

const MAX_AUTH_REDIRECT_LENGTH = 512;
const MAX_AUTH_EMAIL_LENGTH = 254;
const MAX_AUTH_NAME_LENGTH = 120;
const MAX_AUTH_OTP_LENGTH = 8;
const MAX_AUTH_ERROR_LENGTH = 300;
const MAX_ENVELOPE_OWN_KEYS = 64;
const MAX_AUTH_REQUEST_TIMEOUT_MS = 60_000;
const CANONICAL_AUTH_ORIGIN = 'https://rate.vn';

export const AUTH_REQUEST_TIMEOUT_MS = 15_000;

const AUTH_TIMEOUT_ERRORS = new WeakSet<object>();

const CONTROL_CHARS_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const WHITESPACE_RE = /\s/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ENCODED_BACKSLASH_RE = /%5c/i;
const ENCODED_PATH_SEPARATOR_RE = /%2f|%5c/i;
const ENCODED_LEADING_SLASH_RE = /^\/(?:%2f|%5c)/i;
const AUTH_PORTAL_ROUTE_RE =
  /^\/(?:(?:vi|en|cs)\/)?(?:login|register|forgot-password|two-factor-auth)\/?$/i;
const NON_DIGIT_GLOBAL_RE = /[^0-9]+/g;
const DANGEROUS_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function hasLoneSurrogates(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(value: string): string {
  let result = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      result += value.charAt(i);
    }
  }
  return result;
}

function sliceUtf16Safe(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  const cut = value.slice(0, maxLength);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return cut.slice(0, -1);
  }
  return cut;
}

function safeReadOwnProp(obj: object, key: string): unknown {
  if (DANGEROUS_KEYS.has(key)) return undefined;
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function sanitizeAuthRedirectTarget(rawTarget: unknown): string {
  if (typeof rawTarget !== 'string') return '/';
  if (rawTarget.length > MAX_AUTH_REDIRECT_LENGTH) return '/';
  const cleaned = stripLoneSurrogates(rawTarget)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (
    !cleaned ||
    cleaned.length > MAX_AUTH_REDIRECT_LENGTH ||
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\') ||
    cleaned.includes('\\') ||
    WHITESPACE_RE.test(cleaned) ||
    CONTROL_CHARS_RE.test(cleaned) ||
    SCHEME_PREFIX_RE.test(cleaned) ||
    ENCODED_LEADING_SLASH_RE.test(cleaned) ||
    ENCODED_BACKSLASH_RE.test(cleaned)
  ) {
    return '/';
  }
  try {
    const parsed = new URL(cleaned, CANONICAL_AUTH_ORIGIN);
    // Dot segments ("/.//x", "/%2e//x", "/a/..//x") normalize to a "//x" path,
    // which a router reads as another host: never a target. Also block encoded
    // path separators in pathname and percent-encoded / multi-slash auth loops.
    if (
      parsed.origin !== CANONICAL_AUTH_ORIGIN ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//') ||
      parsed.pathname.includes('\\') ||
      ENCODED_PATH_SEPARATOR_RE.test(parsed.pathname)
    ) {
      return '/';
    }
    const decodedPathname = decodeURIComponent(parsed.pathname);
    if (
      !decodedPathname.startsWith('/') ||
      decodedPathname.startsWith('//') ||
      decodedPathname.includes('\\') ||
      ENCODED_PATH_SEPARATOR_RE.test(decodedPathname) ||
      CONTROL_CHARS_RE.test(decodedPathname) ||
      WHITESPACE_RE.test(decodedPathname)
    ) {
      return '/';
    }
    const collapsedPathname = new URL(
      decodedPathname.replace(/\/+/g, '/'),
      CANONICAL_AUTH_ORIGIN
    ).pathname;
    if (
      AUTH_PORTAL_ROUTE_RE.test(parsed.pathname) ||
      AUTH_PORTAL_ROUTE_RE.test(collapsedPathname)
    ) {
      return '/';
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

export function buildAuthModeHref(
  basePath: '/login' | '/register' | '/two-factor-auth' | '/forgot-password',
  redirectTarget: unknown
): string {
  const safeTarget = sanitizeAuthRedirectTarget(redirectTarget);
  if (safeTarget === '/') return basePath;
  return `${basePath}?callbackUrl=${encodeURIComponent(safeTarget)}`;
}

function sanitizeAuthOrigin(rawOrigin: unknown): string {
  if (typeof rawOrigin !== 'string') return CANONICAL_AUTH_ORIGIN;
  if (
    rawOrigin.length === 0 ||
    rawOrigin.length > MAX_AUTH_REDIRECT_LENGTH ||
    CONTROL_CHARS_RE.test(rawOrigin) ||
    hasLoneSurrogates(rawOrigin)
  ) {
    return CANONICAL_AUTH_ORIGIN;
  }
  const trimmed = rawOrigin.trim();
  if (!trimmed || WHITESPACE_RE.test(trimmed)) {
    return CANONICAL_AUTH_ORIGIN;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      !parsed.username &&
      !parsed.password &&
      parsed.origin !== 'null'
    ) {
      return parsed.origin;
    }
  } catch {
    return CANONICAL_AUTH_ORIGIN;
  }
  return CANONICAL_AUTH_ORIGIN;
}

export function buildAuthEmailRedirectUrl(
  rawOrigin: unknown,
  redirectTarget: unknown
): string {
  const safeOrigin = sanitizeAuthOrigin(rawOrigin);
  const safeTarget = sanitizeAuthRedirectTarget(redirectTarget);
  return `${safeOrigin}${safeTarget}`;
}

export function buildAuthForgotPasswordRedirectUrl(
  rawOrigin: unknown,
  redirectTarget: unknown
): string {
  const safeOrigin = sanitizeAuthOrigin(rawOrigin);
  const safeLoginHref = buildAuthModeHref('/login', redirectTarget);
  try {
    const parsed = new URL(safeLoginHref, safeOrigin);
    if (parsed.origin !== safeOrigin || parsed.pathname !== '/login') {
      return `${safeOrigin}/login`;
    }
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return `${safeOrigin}/login`;
  }
}

export function sanitizeAuthEmail(rawEmail: unknown): string {
  if (typeof rawEmail !== 'string') return '';
  const cleaned = stripLoneSurrogates(rawEmail)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, MAX_AUTH_EMAIL_LENGTH);
}

export function sanitizeAuthFullName(
  rawName: unknown,
  fallbackEmail?: unknown
): string {
  if (typeof rawName === 'string') {
    const cleaned = stripLoneSurrogates(rawName)
      .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) {
      return sliceUtf16Safe(cleaned, MAX_AUTH_NAME_LENGTH);
    }
  }
  const cleanEmail = sanitizeAuthEmail(fallbackEmail);
  if (!cleanEmail) return '';
  const localPart = cleanEmail.split('@')[0] ?? '';
  return sliceUtf16Safe(localPart, MAX_AUTH_NAME_LENGTH);
}

export function sanitizeAuthOtp(rawOtp: unknown): string {
  if (typeof rawOtp !== 'string') return '';
  const cleaned = stripLoneSurrogates(rawOtp)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .replace(NON_DIGIT_GLOBAL_RE, '');
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, MAX_AUTH_OTP_LENGTH);
}

function sanitizeErrorText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, MAX_AUTH_ERROR_LENGTH);
}

export function extractSafeAuthErrorMessage(
  err: unknown,
  fallback: string
): string {
  const safeFallback = sanitizeErrorText(fallback) || 'Authentication failed';
  if (typeof err === 'string') {
    return sanitizeErrorText(err) || safeFallback;
  }
  if (err === null || typeof err !== 'object') {
    return safeFallback;
  }
  let isErrInstance = false;
  try {
    isErrInstance = err instanceof Error;
  } catch {
    isErrInstance = false;
  }
  if (isErrInstance) {
    try {
      const msg = sanitizeErrorText((err as Error).message);
      if (msg) return msg;
    } catch {
      return safeFallback;
    }
  }
  const ownMessage = safeReadOwnProp(err, 'message');
  const cleanedOwn = sanitizeErrorText(ownMessage);
  return cleanedOwn || safeFallback;
}

function safeSearchParam(
  params: Readonly<Pick<URLSearchParams, 'get'>> | null | undefined,
  key: string
): string | null {
  if (!params) return null;
  try {
    const val = params.get(key);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

export function resolveAuthPortalRedirectTarget(
  params: Readonly<Pick<URLSearchParams, 'get'>> | null | undefined
): string {
  const callbackUrl = safeSearchParam(params, 'callbackUrl');
  const trimmedCallback = callbackUrl ? callbackUrl.trim() : '';
  const rawTarget =
    trimmedCallback.length > 0
      ? trimmedCallback
      : safeSearchParam(params, 'returnTo');
  return sanitizeAuthRedirectTarget(rawTarget);
}

function getSafeAuthOrigin(): string {
  try {
    if (typeof window === 'undefined' || !window.location) {
      return CANONICAL_AUTH_ORIGIN;
    }
    return sanitizeAuthOrigin(window.location.origin);
  } catch {
    // Fall back to canonical origin when window.location is unavailable or opaque.
  }
  return CANONICAL_AUTH_ORIGIN;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function hasOwnProtoOrWriteOnlyAccessor(obj: object): boolean {
  try {
    if (Object.getOwnPropertyDescriptor(obj, '__proto__') !== undefined) {
      return true;
    }
    const keys = Object.getOwnPropertyNames(obj);
    if (keys.length > MAX_ENVELOPE_OWN_KEYS) {
      return true;
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      if (key === '__proto__') return true;
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (desc && !('value' in desc) && typeof desc.get !== 'function') {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function readSafeOwnProperty(
  obj: object,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return { ok: false };
  }
  if (!desc) {
    return { ok: true, present: false, value: undefined };
  }
  if (!('value' in desc)) {
    if (typeof desc.get !== 'function') {
      return { ok: false };
    }
    try {
      return { ok: true, present: true, value: desc.get.call(obj) };
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, present: true, value: desc.value };
}

export function isAuthRequestTimeoutError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  try {
    return AUTH_TIMEOUT_ERRORS.has(err);
  } catch {
    return false;
  }
}

export async function withAuthRequestTimeout<T>(
  request: PromiseLike<T> | (() => PromiseLike<T>),
  timeoutMs: number = AUTH_REQUEST_TIMEOUT_MS,
  controller?: AbortController
): Promise<T> {
  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0 &&
    timeoutMs <= MAX_AUTH_REQUEST_TIMEOUT_MS
      ? timeoutMs
      : AUTH_REQUEST_TIMEOUT_MS;

  let timerId: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  try {
    return await new Promise<T>((resolve, reject) => {
      timerId = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          controller?.abort();
        } catch {
          // Ignore abort errors from custom controllers.
        }
        const timeoutErr = new Error('Auth request timed out');
        timeoutErr.name = 'AuthRequestTimeoutError';
        AUTH_TIMEOUT_ERRORS.add(timeoutErr);
        reject(timeoutErr);
      }, effectiveTimeoutMs);

      let pending: PromiseLike<T>;
      try {
        pending = typeof request === 'function' ? request() : request;
      } catch (syncErr) {
        settled = true;
        reject(syncErr);
        return;
      }

      Promise.resolve(pending).then(
        (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        }
      );
    });
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

export type ParsedSupabaseAuthEnvelope =
  | {
      readonly ok: true;
      readonly error: unknown;
      readonly hasSession: boolean;
      readonly session: Record<string, unknown> | null;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid_envelope'
        | 'invalid_data'
        | 'invalid_session'
        | 'hostile_property';
    };

export function parseSupabaseAuthEnvelope(
  rawEnvelope: unknown
): ParsedSupabaseAuthEnvelope {
  if (!isPlainObject(rawEnvelope)) {
    return { ok: false, reason: 'invalid_envelope' };
  }
  if (hasOwnProtoOrWriteOnlyAccessor(rawEnvelope)) {
    return { ok: false, reason: 'hostile_property' };
  }

  const errorProp = readSafeOwnProperty(rawEnvelope, 'error');
  if (!errorProp.ok) {
    return { ok: false, reason: 'hostile_property' };
  }
  const dataProp = readSafeOwnProperty(rawEnvelope, 'data');
  if (!dataProp.ok) {
    return { ok: false, reason: 'hostile_property' };
  }
  if (!dataProp.present && !errorProp.present) {
    return { ok: false, reason: 'invalid_envelope' };
  }

  const hasError =
    errorProp.present &&
    errorProp.value !== null &&
    errorProp.value !== undefined;

  if (hasError) {
    const errVal = errorProp.value;
    if (typeof errVal === 'object' && errVal !== null) {
      if (hasOwnProtoOrWriteOnlyAccessor(errVal)) {
        return { ok: false, reason: 'hostile_property' };
      }
    } else if (typeof errVal === 'string') {
      if (errVal.trim().length === 0) {
        return { ok: false, reason: 'invalid_envelope' };
      }
    } else {
      return { ok: false, reason: 'invalid_envelope' };
    }
  }

  const dataVal = dataProp.value;
  if (dataVal === null || dataVal === undefined) {
    if (hasError) {
      return {
        ok: true,
        error: errorProp.value,
        hasSession: false,
        session: null,
      };
    }
    return { ok: false, reason: 'invalid_data' };
  }

  if (!isPlainObject(dataVal)) {
    return { ok: false, reason: 'invalid_data' };
  }
  if (hasOwnProtoOrWriteOnlyAccessor(dataVal)) {
    return { ok: false, reason: 'hostile_property' };
  }

  const sessionProp = readSafeOwnProperty(dataVal, 'session');
  if (!sessionProp.ok) {
    return { ok: false, reason: 'hostile_property' };
  }

  if (hasError) {
    return {
      ok: true,
      error: errorProp.value,
      hasSession: false,
      session: null,
    };
  }

  const sessionVal = sessionProp.value;
  if (sessionVal === null || sessionVal === undefined) {
    return {
      ok: true,
      error: null,
      hasSession: false,
      session: null,
    };
  }

  if (!isPlainObject(sessionVal)) {
    return { ok: false, reason: 'invalid_session' };
  }
  if (hasOwnProtoOrWriteOnlyAccessor(sessionVal)) {
    return { ok: false, reason: 'hostile_property' };
  }

  const tokenProp = readSafeOwnProperty(sessionVal, 'access_token');
  if (!tokenProp.ok) {
    return { ok: false, reason: 'hostile_property' };
  }
  if (
    typeof tokenProp.value !== 'string' ||
    tokenProp.value.trim().length === 0 ||
    CONTROL_CHARS_RE.test(tokenProp.value) ||
    hasLoneSurrogates(tokenProp.value)
  ) {
    return { ok: false, reason: 'invalid_session' };
  }

  return {
    ok: true,
    error: null,
    hasSession: true,
    session: sessionVal,
  };
}

export interface AuthPortalSupabaseClient {
  readonly auth: {
    signInWithPassword: (credentials: {
      email: string;
      password: string;
    }) => Promise<unknown>;
    signUp: (credentials: {
      email: string;
      password: string;
      options?: {
        emailRedirectTo?: string;
        data?: {
          full_name: string;
        };
      };
    }) => Promise<unknown>;
    resetPasswordForEmail: (
      email: string,
      options?: {
        redirectTo?: string;
      }
    ) => Promise<unknown>;
    signInWithOtp: (credentials: { email: string }) => Promise<unknown>;
    verifyOtp: (params: {
      email: string;
      token: string;
      type: 'email';
    }) => Promise<unknown>;
  };
}

export interface AuthPortalRequestRefs {
  readonly mountedRef: { current: boolean };
  readonly inFlightRef: { current: boolean };
  readonly requestSeqRef: { current: number };
  readonly activeControllerRef?: { current: AbortController | null };
}

export interface AuthPortalCopyMessages {
  readonly errPasswordMismatch: string;
  readonly errPasswordShort: string;
  readonly errInvalidCredentials: string;
  readonly errGeneric: string;
  readonly okLogin: string;
  readonly okRegister: string;
  readonly okResetSent: string;
  readonly okOtpSent: string;
  readonly okOtpVerified: string;
}

export interface AuthPortalStateCallbacks {
  readonly setLoading: (loading: boolean) => void;
  readonly setErrorMessage: (message: string | null) => void;
  readonly setSuccessMessage: (message: string | null) => void;
  readonly navigateAfterAuth: (target: string, refreshAfter: boolean) => void;
}

export type AuthPortalExecutionOutcome =
  | 'ignored_in_flight'
  | 'ignored_empty_email'
  | 'stale'
  | 'validation_error'
  | 'error'
  | 'success';

function mergeAbortSignals(
  existing: AbortSignal | null | undefined,
  controllerSignal: AbortSignal
): AbortSignal {
  if (!existing) return controllerSignal;
  if (
    typeof AbortSignal !== 'undefined' &&
    typeof AbortSignal.any === 'function'
  ) {
    try {
      return AbortSignal.any([existing, controllerSignal]);
    } catch {
      return controllerSignal;
    }
  }
  return controllerSignal;
}

function canProxyPropertyValue(target: object, prop: PropertyKey): boolean {
  const desc = Object.getOwnPropertyDescriptor(target, prop);
  if (!desc) return true;
  return desc.configurable === true || desc.writable === true;
}

function createScopedAuthClient(
  auth: AuthPortalSupabaseClient['auth'],
  controller: AbortController,
  isStillActive: () => boolean
): AuthPortalSupabaseClient['auth'] {
  const isAbortedOrStale = () => controller.signal.aborted || !isStillActive();

  let hasGuardedHooks = false;
  try {
    const rec = auth as unknown as Record<string, unknown>;
    hasGuardedHooks =
      typeof rec.fetch === 'function' ||
      typeof rec._saveSession === 'function' ||
      (typeof rec.storage === 'object' && rec.storage !== null);
  } catch {
    return auth;
  }
  if (!hasGuardedHooks) {
    return auth;
  }

  return new Proxy(auth as unknown as Record<string, unknown>, {
    get(target, prop, receiver) {
      if (
        prop === 'fetch' &&
        typeof target.fetch === 'function' &&
        canProxyPropertyValue(target, prop)
      ) {
        const baseFetch = target.fetch as (
          input: RequestInfo | URL,
          init?: RequestInit
        ) => Promise<Response>;
        return async (input: RequestInfo | URL, init?: RequestInit) => {
          if (isAbortedOrStale()) {
            throw new DOMException('Auth request aborted', 'AbortError');
          }
          const mergedSignal = mergeAbortSignals(
            init?.signal,
            controller.signal
          );
          const response = await baseFetch.call(target, input, {
            ...init,
            signal: mergedSignal,
          });
          if (isAbortedOrStale()) {
            try {
              await response?.body?.cancel?.();
            } catch {
              // Best-effort cancellation of stale response stream.
            }
            throw new DOMException('Auth request aborted', 'AbortError');
          }
          return response;
        };
      }

      if (
        prop === '_saveSession' &&
        typeof target._saveSession === 'function' &&
        canProxyPropertyValue(target, prop)
      ) {
        const baseSaveSession = target._saveSession as (
          ...args: unknown[]
        ) => Promise<unknown>;
        return async (...args: unknown[]) => {
          if (isAbortedOrStale()) {
            throw new DOMException('Auth request aborted', 'AbortError');
          }
          return baseSaveSession.apply(target, args);
        };
      }

      if (
        prop === '_notifyAllSubscribers' &&
        typeof target._notifyAllSubscribers === 'function' &&
        canProxyPropertyValue(target, prop)
      ) {
        const baseNotify = target._notifyAllSubscribers as (
          ...args: unknown[]
        ) => Promise<unknown>;
        return async (...args: unknown[]) => {
          if (isAbortedOrStale()) {
            return;
          }
          return baseNotify.apply(target, args);
        };
      }

      if (
        (prop === 'storage' || prop === 'userStorage') &&
        typeof target[prop] === 'object' &&
        target[prop] !== null &&
        canProxyPropertyValue(target, prop)
      ) {
        const baseStorage = target[prop] as Record<string, unknown>;
        return new Proxy(baseStorage, {
          get(storageTarget, storageProp, storageReceiver) {
            if (
              (storageProp === 'setItem' || storageProp === 'removeItem') &&
              typeof storageTarget[storageProp] === 'function' &&
              canProxyPropertyValue(storageTarget, storageProp)
            ) {
              const baseMethod = storageTarget[storageProp] as (
                ...args: unknown[]
              ) => unknown;
              return (...args: unknown[]) => {
                if (isAbortedOrStale()) {
                  return;
                }
                return baseMethod.apply(storageTarget, args);
              };
            }
            const storageVal = Reflect.get(
              storageTarget,
              storageProp,
              storageReceiver
            );
            return typeof storageVal === 'function'
              ? storageVal.bind(storageTarget)
              : storageVal;
          },
        });
      }

      return Reflect.get(target, prop, receiver);
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  }) as unknown as AuthPortalSupabaseClient['auth'];
}

export function invalidateAuthPortalRequests(
  refs: AuthPortalRequestRefs,
  options?: { readonly unmount?: boolean }
): number {
  if (options?.unmount) {
    refs.mountedRef.current = false;
  }
  refs.requestSeqRef.current += 1;
  refs.inFlightRef.current = false;
  const activeCtrl = refs.activeControllerRef?.current;
  if (refs.activeControllerRef) {
    refs.activeControllerRef.current = null;
  }
  if (activeCtrl) {
    try {
      activeCtrl.abort();
    } catch {
      // Ignore abort errors from custom controllers.
    }
  }
  return refs.requestSeqRef.current;
}

function isActiveAuthRequest(
  refs: AuthPortalRequestRefs,
  seq: number
): boolean {
  return refs.mountedRef.current && refs.requestSeqRef.current === seq;
}

export interface ExecuteAuthPortalSubmissionInput {
  readonly mode: RateAuthMode;
  readonly email: string;
  readonly password: string;
  readonly confirmPassword: string;
  readonly fullName: string;
  readonly otpToken: string;
  readonly redirectTarget: string;
  readonly origin: string;
  readonly copy: AuthPortalCopyMessages;
  readonly refs: AuthPortalRequestRefs;
  readonly callbacks: AuthPortalStateCallbacks;
  readonly getSupabase: () => AuthPortalSupabaseClient;
  readonly timeoutMs?: number;
}

export async function executeAuthPortalSubmission(
  input: ExecuteAuthPortalSubmissionInput
): Promise<AuthPortalExecutionOutcome> {
  const { refs, callbacks, copy } = input;
  if (!refs.mountedRef.current || refs.inFlightRef.current) {
    return 'ignored_in_flight';
  }

  refs.inFlightRef.current = true;
  const seq = (refs.requestSeqRef.current += 1);
  const controller = new AbortController();
  if (refs.activeControllerRef) {
    refs.activeControllerRef.current = controller;
  }
  const isStillActive = () => isActiveAuthRequest(refs, seq);

  callbacks.setErrorMessage(null);
  callbacks.setSuccessMessage(null);
  callbacks.setLoading(true);

  const timeoutMs = input.timeoutMs ?? AUTH_REQUEST_TIMEOUT_MS;
  const safeRedirectTarget = sanitizeAuthRedirectTarget(input.redirectTarget);

  try {
    const trimmedEmail = sanitizeAuthEmail(input.email);

    if (input.mode === 'login') {
      if (input.password.length < PASSWORD_MIN_LENGTH) {
        if (isStillActive()) {
          callbacks.setErrorMessage(copy.errPasswordShort);
        }
        return 'validation_error';
      }

      const auth = createScopedAuthClient(
        input.getSupabase().auth,
        controller,
        isStillActive
      );
      const raw = await withAuthRequestTimeout(
        () =>
          auth.signInWithPassword({
            email: trimmedEmail,
            password: input.password,
          }),
        timeoutMs,
        controller
      );

      if (!isStillActive()) return 'stale';

      const parsed = parseSupabaseAuthEnvelope(raw);
      if (!parsed.ok || parsed.error !== null || !parsed.hasSession) {
        callbacks.setErrorMessage(
          parsed.ok
            ? extractSafeAuthErrorMessage(
                parsed.error,
                copy.errInvalidCredentials
              )
            : copy.errInvalidCredentials
        );
        return 'error';
      }

      callbacks.setSuccessMessage(copy.okLogin);
      if (!isStillActive()) return 'stale';
      callbacks.navigateAfterAuth(safeRedirectTarget, true);
      return 'success';
    }

    if (input.mode === 'register') {
      if (input.password.length < PASSWORD_MIN_LENGTH) {
        if (isStillActive()) {
          callbacks.setErrorMessage(copy.errPasswordShort);
        }
        return 'validation_error';
      }
      if (input.password !== input.confirmPassword) {
        if (isStillActive()) {
          callbacks.setErrorMessage(copy.errPasswordMismatch);
        }
        return 'validation_error';
      }

      const auth = createScopedAuthClient(
        input.getSupabase().auth,
        controller,
        isStillActive
      );
      const raw = await withAuthRequestTimeout(
        () =>
          auth.signUp({
            email: trimmedEmail,
            password: input.password,
            options: {
              emailRedirectTo: buildAuthEmailRedirectUrl(
                input.origin,
                safeRedirectTarget
              ),
              data: {
                full_name: sanitizeAuthFullName(input.fullName, trimmedEmail),
              },
            },
          }),
        timeoutMs,
        controller
      );

      if (!isStillActive()) return 'stale';

      const parsed = parseSupabaseAuthEnvelope(raw);
      if (!parsed.ok || parsed.error !== null) {
        callbacks.setErrorMessage(
          parsed.ok
            ? extractSafeAuthErrorMessage(parsed.error, copy.errGeneric)
            : copy.errGeneric
        );
        return 'error';
      }

      callbacks.setSuccessMessage(copy.okRegister);
      if (parsed.hasSession && isStillActive()) {
        callbacks.navigateAfterAuth(safeRedirectTarget, true);
      }
      return 'success';
    }

    if (input.mode === 'forgot-password') {
      const auth = createScopedAuthClient(
        input.getSupabase().auth,
        controller,
        isStillActive
      );
      const raw = await withAuthRequestTimeout(
        () =>
          auth.resetPasswordForEmail(trimmedEmail, {
            redirectTo: buildAuthForgotPasswordRedirectUrl(
              input.origin,
              safeRedirectTarget
            ),
          }),
        timeoutMs,
        controller
      );

      if (!isStillActive()) return 'stale';

      const parsed = parseSupabaseAuthEnvelope(raw);
      if (!parsed.ok || parsed.error !== null) {
        callbacks.setErrorMessage(
          parsed.ok
            ? extractSafeAuthErrorMessage(parsed.error, copy.errGeneric)
            : copy.errGeneric
        );
        return 'error';
      }

      callbacks.setSuccessMessage(copy.okResetSent);
      return 'success';
    }

    if (input.mode === 'two-factor-auth') {
      const cleanOtp = sanitizeAuthOtp(input.otpToken);
      const auth = createScopedAuthClient(
        input.getSupabase().auth,
        controller,
        isStillActive
      );

      if (!cleanOtp) {
        const raw = await withAuthRequestTimeout(
          () =>
            auth.signInWithOtp({
              email: trimmedEmail,
            }),
          timeoutMs,
          controller
        );

        if (!isStillActive()) return 'stale';

        const parsed = parseSupabaseAuthEnvelope(raw);
        if (!parsed.ok || parsed.error !== null) {
          callbacks.setErrorMessage(
            parsed.ok
              ? extractSafeAuthErrorMessage(parsed.error, copy.errGeneric)
              : copy.errGeneric
          );
          return 'error';
        }

        callbacks.setSuccessMessage(copy.okOtpSent);
        return 'success';
      }

      const raw = await withAuthRequestTimeout(
        () =>
          auth.verifyOtp({
            email: trimmedEmail,
            token: cleanOtp,
            type: 'email',
          }),
        timeoutMs,
        controller
      );

      if (!isStillActive()) return 'stale';

      const parsed = parseSupabaseAuthEnvelope(raw);
      if (!parsed.ok || parsed.error !== null || !parsed.hasSession) {
        callbacks.setErrorMessage(
          parsed.ok
            ? extractSafeAuthErrorMessage(parsed.error, copy.errGeneric)
            : copy.errGeneric
        );
        return 'error';
      }

      callbacks.setSuccessMessage(copy.okOtpVerified);
      if (!isStillActive()) return 'stale';
      callbacks.navigateAfterAuth(safeRedirectTarget, true);
      return 'success';
    }

    if (isStillActive()) {
      callbacks.setErrorMessage(copy.errGeneric);
    }
    return 'error';
  } catch (err) {
    if (!isStillActive()) return 'stale';
    const message = isAuthRequestTimeoutError(err)
      ? copy.errGeneric
      : extractSafeAuthErrorMessage(err, copy.errGeneric);
    callbacks.setErrorMessage(message);
    return 'error';
  } finally {
    if (refs.requestSeqRef.current === seq) {
      if (
        refs.activeControllerRef &&
        refs.activeControllerRef.current === controller
      ) {
        refs.activeControllerRef.current = null;
      }
      refs.inFlightRef.current = false;
      if (refs.mountedRef.current) {
        callbacks.setLoading(false);
      }
    }
  }
}

export interface ExecuteSendOtpRequestInput {
  readonly email: string;
  readonly copy: Pick<AuthPortalCopyMessages, 'errGeneric' | 'okOtpSent'>;
  readonly refs: AuthPortalRequestRefs;
  readonly callbacks: Pick<
    AuthPortalStateCallbacks,
    'setLoading' | 'setErrorMessage' | 'setSuccessMessage'
  >;
  readonly getSupabase: () => AuthPortalSupabaseClient;
  readonly timeoutMs?: number;
}

export async function executeSendOtpRequest(
  input: ExecuteSendOtpRequestInput
): Promise<AuthPortalExecutionOutcome> {
  const { refs, callbacks, copy } = input;
  if (!refs.mountedRef.current || refs.inFlightRef.current) {
    return 'ignored_in_flight';
  }

  const trimmedEmail = sanitizeAuthEmail(input.email);
  if (!trimmedEmail) {
    return 'ignored_empty_email';
  }

  refs.inFlightRef.current = true;
  const seq = (refs.requestSeqRef.current += 1);
  const controller = new AbortController();
  if (refs.activeControllerRef) {
    refs.activeControllerRef.current = controller;
  }
  const isStillActive = () => isActiveAuthRequest(refs, seq);

  callbacks.setErrorMessage(null);
  callbacks.setSuccessMessage(null);
  callbacks.setLoading(true);

  try {
    const auth = createScopedAuthClient(
      input.getSupabase().auth,
      controller,
      isStillActive
    );
    const raw = await withAuthRequestTimeout(
      () =>
        auth.signInWithOtp({
          email: trimmedEmail,
        }),
      input.timeoutMs ?? AUTH_REQUEST_TIMEOUT_MS,
      controller
    );

    if (!isStillActive()) return 'stale';

    const parsed = parseSupabaseAuthEnvelope(raw);
    if (!parsed.ok || parsed.error !== null) {
      callbacks.setErrorMessage(
        parsed.ok
          ? extractSafeAuthErrorMessage(parsed.error, copy.errGeneric)
          : copy.errGeneric
      );
      return 'error';
    }

    callbacks.setSuccessMessage(copy.okOtpSent);
    return 'success';
  } catch (err) {
    if (!isStillActive()) return 'stale';
    const message = isAuthRequestTimeoutError(err)
      ? copy.errGeneric
      : extractSafeAuthErrorMessage(err, copy.errGeneric);
    callbacks.setErrorMessage(message);
    return 'error';
  } finally {
    if (refs.requestSeqRef.current === seq) {
      if (
        refs.activeControllerRef &&
        refs.activeControllerRef.current === controller
      ) {
        refs.activeControllerRef.current = null;
      }
      refs.inFlightRef.current = false;
      if (refs.mountedRef.current) {
        callbacks.setLoading(false);
      }
    }
  }
}

export default function RateAuthPortal({ mode }: RateAuthPortalProps) {
  const t = useTranslations('authPortal');
  const copy = {
    badge: t('badge'),
    trustTitle: t('trustTitle'),
    trustSubtitle: t('trustSubtitle'),
    feature1Title: t('feature1Title'),
    feature1Desc: t('feature1Desc'),
    feature2Title: t('feature2Title'),
    feature2Desc: t('feature2Desc'),
    feature3Title: t('feature3Title'),
    feature3Desc: t('feature3Desc'),
    loginTitle: t('loginTitle'),
    loginSub: t('loginSub'),
    registerTitle: t('registerTitle'),
    registerSub: t('registerSub'),
    forgotTitle: t('forgotTitle'),
    forgotSub: t('forgotSub'),
    otpTitle: t('otpTitle'),
    otpSub: t('otpSub'),
    fullNameLabel: t('fullNameLabel'),
    fullNamePlaceholder: t('fullNamePlaceholder'),
    emailLabel: t('emailLabel'),
    emailPlaceholder: t('emailPlaceholder'),
    passwordLabel: t('passwordLabel'),
    passwordPlaceholder: t('passwordPlaceholder'),
    confirmPasswordLabel: t('confirmPasswordLabel'),
    confirmPasswordPlaceholder: t('confirmPasswordPlaceholder'),
    otpLabel: t('otpLabel'),
    otpPlaceholder: t('otpPlaceholder'),
    loginBtn: t('loginBtn'),
    registerBtn: t('registerBtn'),
    forgotBtn: t('forgotBtn'),
    otpVerifyBtn: t('otpVerifyBtn'),
    sendMagicOtpBtn: t('sendMagicOtpBtn'),
    submitting: t('submitting'),
    switchToRegister: t('switchToRegister'),
    switchToLogin: t('switchToLogin'),
    forgotLink: t('forgotLink'),
    otpLink: t('otpLink'),
    errPasswordMismatch: t('errPasswordMismatch'),
    errPasswordShort: t('errPasswordShort', { min: PASSWORD_MIN_LENGTH }),
    errInvalidCredentials: t('errInvalidCredentials'),
    errGeneric: t('errGeneric'),
    okLogin: t('okLogin'),
    okRegister: t('okRegister'),
    okResetSent: t('okResetSent'),
    okOtpSent: t('okOtpSent'),
    okOtpVerified: t('okOtpVerified'),
  };
  const router = useRouter();
  const searchParams = useSearchParams();
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);
  const prevModeRef = useRef<RateAuthMode>(mode);

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState(() =>
    sanitizeAuthEmail(safeSearchParam(searchParams, 'email'))
  );
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [otpToken, setOtpToken] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(() =>
    safeSearchParam(searchParams, 'error') ? copy.errInvalidCredentials : null
  );
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      invalidateAuthPortalRequests(
        { mountedRef, inFlightRef, requestSeqRef, activeControllerRef },
        { unmount: true }
      );
    };
  }, []);

  useEffect(() => {
    if (prevModeRef.current !== mode) {
      prevModeRef.current = mode;
      invalidateAuthPortalRequests({
        mountedRef,
        inFlightRef,
        requestSeqRef,
        activeControllerRef,
      });
      setLoading(false);
      setErrorMessage(null);
      setSuccessMessage(null);
    }
  }, [mode]);

  const redirectTarget = resolveAuthPortalRedirectTarget(searchParams);
  const loginHref = buildAuthModeHref('/login', redirectTarget);
  const registerHref = buildAuthModeHref('/register', redirectTarget);
  const otpHref = buildAuthModeHref('/two-factor-auth', redirectTarget);
  const forgotHref = buildAuthModeHref('/forgot-password', redirectTarget);

  const navigateAfterAuth = (target: string, refreshAfter: boolean) => {
    const activeSeq = requestSeqRef.current;
    try {
      router.push(target);
      if (refreshAfter) {
        router.refresh();
      }
    } catch {
      if (mountedRef.current && requestSeqRef.current === activeSeq) {
        setErrorMessage(copy.errGeneric);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlightRef.current) return;
    await executeAuthPortalSubmission({
      mode,
      email,
      password,
      confirmPassword,
      fullName,
      otpToken,
      redirectTarget,
      origin: getSafeAuthOrigin(),
      copy,
      refs: { mountedRef, inFlightRef, requestSeqRef, activeControllerRef },
      callbacks: {
        setLoading,
        setErrorMessage,
        setSuccessMessage,
        navigateAfterAuth,
      },
      getSupabase: getBrowserSupabase,
    });
  };

  const handleSendOtpCode = async () => {
    if (inFlightRef.current) return;
    await executeSendOtpRequest({
      email,
      copy,
      refs: { mountedRef, inFlightRef, requestSeqRef, activeControllerRef },
      callbacks: {
        setLoading,
        setErrorMessage,
        setSuccessMessage,
      },
      getSupabase: getBrowserSupabase,
    });
  };

  const headingTitle =
    mode === 'login'
      ? copy.loginTitle
      : mode === 'register'
        ? copy.registerTitle
        : mode === 'forgot-password'
          ? copy.forgotTitle
          : copy.otpTitle;

  const headingSub =
    mode === 'login'
      ? copy.loginSub
      : mode === 'register'
        ? copy.registerSub
        : mode === 'forgot-password'
          ? copy.forgotSub
          : copy.otpSub;

  const trustFeatures: ReadonlyArray<{
    readonly key: string;
    readonly icon: RouteUiIconName;
    readonly iconClass: string;
    readonly title: string;
    readonly desc: string;
  }> = [
    {
      key: 'reviews',
      icon: 'starFill',
      iconClass: 'bg-brand-bg text-ink-primary',
      title: copy.feature1Title,
      desc: copy.feature1Desc,
    },
    {
      key: 'alerts',
      icon: 'bellFill',
      iconClass: 'bg-status-info-bg text-status-info-fg',
      title: copy.feature2Title,
      desc: copy.feature2Desc,
    },
    {
      key: 'audit',
      icon: 'shieldCheck',
      iconClass: 'bg-status-good-bg text-status-good-fg',
      title: copy.feature3Title,
      desc: copy.feature3Desc,
    },
  ];

  const quickLinks = [
    { href: '/smartphones', label: t('pillSmartphones') },
    { href: '/laptops', label: t('pillLaptops') },
    { href: '/merchants', label: t('pillMerchants') },
    { href: '/watchlist', label: t('pillWatchlist') },
  ] as const;

  const modeTabs: ReadonlyArray<{
    id: RateAuthMode;
    href: string;
    label: string;
  }> = [
    { id: 'login', href: loginHref, label: t('tabLogin') },
    { id: 'register', href: registerHref, label: t('tabRegister') },
    { id: 'two-factor-auth', href: otpHref, label: t('tabOtp') },
    { id: 'forgot-password', href: forgotHref, label: t('tabReset') },
  ];

  return (
    <section className="bg-canvas py-[32px]! sm:py-[48px]!">
      <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px] lg:py-[16px]">
        <div className="grid grid-cols-1 items-stretch gap-[24px] lg:grid-cols-12">
          {/* Left Column: Rate Trust & Security Architecture */}
          <div className="order-[2] flex lg:order-[1] lg:col-span-6">
            <Card className="rate-surface-dark rate-ink-on-dark flex w-full flex-col justify-between">
              <CardContent className="flex h-full flex-col justify-between p-[24px] sm:p-[28px] xl:p-[40px]">
                <div>
                  <Badge variant="brand" className="mb-[12px]">
                    <RouteUiIcon
                      name="shieldLockFill"
                      className="shrink-0 text-ink-primary"
                      aria-hidden="true"
                    />
                    <span>{copy.badge}</span>
                  </Badge>
                  <h1 className="mt-[0px]! mb-[12px]! text-[26px]! leading-[1.2]! font-bold! text-fg-primary! sm:text-[30px]!">
                    {copy.trustTitle}
                  </h1>
                  <p className="mt-[0px]! mb-[24px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
                    {copy.trustSubtitle}
                  </p>

                  <div className="flex flex-col gap-[12px]">
                    {trustFeatures.map(
                      ({ key, icon, iconClass, title, desc }) => (
                        <div
                          key={key}
                          className="flex items-start gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]"
                        >
                          <div
                            className={`flex h-[36px] w-[36px] shrink-0 items-center justify-center rounded-[8px] ${iconClass}`}
                          >
                            <RouteUiIcon name={icon} aria-hidden="true" />
                          </div>
                          <div className="min-w-0">
                            <div className="mb-[2px] text-[15px] font-semibold text-fg-primary">
                              {title}
                            </div>
                            <div className="text-[13px] leading-[1.5] text-fg-secondary">
                              {desc}
                            </div>
                          </div>
                        </div>
                      )
                    )}
                  </div>
                </div>

                <div className="mt-[24px] flex flex-wrap gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[16px]">
                  {quickLinks.map((item) => (
                    <Button
                      key={item.href}
                      variant="outline"
                      size="sm"
                      wrap
                      asChild
                    >
                      <IntentLink href={item.href}>{item.label}</IntentLink>
                    </Button>
                  ))}
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Right Column: Interactive Supabase Auth Form */}
          <div className="order-[1] flex lg:order-[2] lg:col-span-6">
            <Card className="w-full">
              <CardContent className="p-[24px] sm:p-[28px] xl:p-[40px]">
                {/* Mode Switcher Tabs */}
                <div className="mb-[20px] flex flex-wrap gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[16px]">
                  {modeTabs.map((tab) => {
                    const isActive = mode === tab.id;
                    return (
                      <Button
                        key={tab.id}
                        variant={isActive ? 'primary' : 'outline'}
                        size="sm"
                        wrap
                        asChild
                      >
                        <IntentLink
                          href={tab.href}
                          aria-current={isActive ? 'page' : undefined}
                        >
                          {tab.label}
                        </IntentLink>
                      </Button>
                    );
                  })}
                </div>

                <h2 className="mt-[0px]! mb-[8px]! text-[22px]! leading-[1.3]! font-bold! text-fg-primary! sm:text-[24px]!">
                  {headingTitle}
                </h2>
                <p className="mt-[0px]! mb-[20px]! text-[14px]! leading-[1.5]! text-fg-secondary!">
                  {headingSub}
                </p>

                {errorMessage && (
                  <div
                    className="mb-[16px] flex items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[10px] text-[13px] font-medium text-status-bad-fg"
                    role="alert"
                  >
                    <RouteUiIcon
                      name="exclamationTriangleFill"
                      className="shrink-0"
                      aria-hidden="true"
                    />
                    <span>{errorMessage}</span>
                  </div>
                )}

                {successMessage && (
                  <div
                    className="mb-[16px] flex items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-good-fg/35 bg-status-good-bg px-[12px] py-[10px] text-[13px] font-medium text-status-good-fg"
                    role="status"
                  >
                    <RouteUiIcon
                      name="checkCircleFill"
                      className="shrink-0"
                      aria-hidden="true"
                    />
                    <span>{successMessage}</span>
                  </div>
                )}

                <form
                  onSubmit={handleSubmit}
                  className="flex flex-col gap-[16px]"
                >
                  {mode === 'register' && (
                    <div>
                      <label
                        htmlFor="rate-auth-fullname"
                        className="mb-[6px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                      >
                        <RouteUiIcon
                          name="personFill"
                          className="shrink-0 text-ink-primary"
                          aria-hidden="true"
                        />
                        <span>{copy.fullNameLabel}</span>
                      </label>
                      <Input
                        id="rate-auth-fullname"
                        type="text"
                        autoComplete="name"
                        placeholder={copy.fullNamePlaceholder}
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        required
                      />
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="rate-auth-email"
                      className="mb-[6px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                    >
                      <RouteUiIcon
                        name="envelopeFill"
                        className="shrink-0 text-ink-primary"
                        aria-hidden="true"
                      />
                      <span>{copy.emailLabel}</span>
                    </label>
                    <Input
                      id="rate-auth-email"
                      type="email"
                      autoComplete="email"
                      placeholder={copy.emailPlaceholder}
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                    />
                  </div>

                  {(mode === 'login' || mode === 'register') && (
                    <div>
                      <div className="mb-[6px] flex flex-wrap items-center justify-between gap-[8px]">
                        <label
                          htmlFor="rate-auth-password"
                          className="mb-[0px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                        >
                          <RouteUiIcon
                            name="lockFill"
                            className="shrink-0 text-ink-primary"
                            aria-hidden="true"
                          />
                          <span>{copy.passwordLabel}</span>
                        </label>
                        {mode === 'login' && (
                          <IntentLink
                            href={forgotHref}
                            data-slot="link"
                            className="text-[13px] font-medium text-ink-primary no-underline hover:text-brand-hover hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                          >
                            {copy.forgotLink}
                          </IntentLink>
                        )}
                      </div>
                      <Input
                        id="rate-auth-password"
                        type="password"
                        autoComplete={
                          mode === 'login' ? 'current-password' : 'new-password'
                        }
                        placeholder={copy.passwordPlaceholder}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        minLength={PASSWORD_MIN_LENGTH}
                        required
                      />
                    </div>
                  )}

                  {mode === 'register' && (
                    <div>
                      <label
                        htmlFor="rate-auth-confirm"
                        className="mb-[6px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                      >
                        <RouteUiIcon
                          name="keyFill"
                          className="shrink-0 text-ink-primary"
                          aria-hidden="true"
                        />
                        <span>{copy.confirmPasswordLabel}</span>
                      </label>
                      <Input
                        id="rate-auth-confirm"
                        type="password"
                        autoComplete="new-password"
                        placeholder={copy.confirmPasswordPlaceholder}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        minLength={PASSWORD_MIN_LENGTH}
                        required
                      />
                    </div>
                  )}

                  {mode === 'two-factor-auth' && (
                    <div>
                      <div className="mb-[6px] flex flex-wrap items-center justify-between gap-[8px]">
                        <label
                          htmlFor="rate-auth-otp"
                          className="mb-[0px] flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary"
                        >
                          <RouteUiIcon
                            name="keyFill"
                            className="shrink-0 text-ink-primary"
                            aria-hidden="true"
                          />
                          <span>{copy.otpLabel}</span>
                        </label>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          wrap
                          onClick={handleSendOtpCode}
                          disabled={loading || !sanitizeAuthEmail(email)}
                          className="h-auto! min-h-[24px]! px-[6px]! py-[4px]! text-[13px]! font-medium text-ink-primary hover:text-brand-hover"
                        >
                          {copy.sendMagicOtpBtn}
                        </Button>
                      </div>
                      <Input
                        id="rate-auth-otp"
                        type="text"
                        autoComplete="one-time-code"
                        inputMode="numeric"
                        maxLength={8}
                        className="rate-mono text-center text-[18px] font-bold tracking-[0.2em]"
                        placeholder={copy.otpPlaceholder}
                        value={otpToken}
                        onChange={(e) => setOtpToken(e.target.value)}
                      />
                    </div>
                  )}

                  <Button
                    type="submit"
                    variant="primary"
                    disabled={loading}
                    wrap
                    className="mt-[8px] w-full"
                  >
                    <span>
                      {loading
                        ? copy.submitting
                        : mode === 'login'
                          ? copy.loginBtn
                          : mode === 'register'
                            ? copy.registerBtn
                            : mode === 'forgot-password'
                              ? copy.forgotBtn
                              : sanitizeAuthOtp(otpToken)
                                ? copy.otpVerifyBtn
                                : copy.sendMagicOtpBtn}
                    </span>
                    <RouteUiIcon name="arrowRight" aria-hidden="true" />
                  </Button>
                </form>

                <div className="mt-[24px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[16px] text-[13px]">
                  {mode === 'login' ? (
                    <>
                      <IntentLink
                        href={registerHref}
                        data-slot="link"
                        className="font-semibold text-fg-primary no-underline hover:text-ink-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                      >
                        {copy.switchToRegister}
                      </IntentLink>
                      <IntentLink
                        href={otpHref}
                        data-slot="link"
                        className="text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                      >
                        {copy.otpLink}
                      </IntentLink>
                    </>
                  ) : (
                    <IntentLink
                      href={loginHref}
                      data-slot="link"
                      className="font-semibold text-fg-primary no-underline hover:text-ink-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                    >
                      {copy.switchToLogin}
                    </IntentLink>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </section>
  );
}

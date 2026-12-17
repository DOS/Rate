'use client';

import { useSyncExternalStore } from 'react';
import { cleanVariantKey } from '@/lib/variant-key';
import { isPlainRecord, readSafeOwnProp } from '@/lib/client-guards';

// The size on an Item page lives in `?v=` and is read in the browser only, so
// the page itself stays static (ISR) for every size (DOS/Rate#1154, Q1).
const VARIANT_EVENT = 'rate:item-variant';
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_SEARCH_LEN = 8_192;
const MAX_VARIANT_KEYS = 500;
const EMPTY_VARIANT_KEYS: readonly string[] = [];
const noopSubscribe = () => () => {};
const returnNull = () => null;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function hasOwnVariantKey(keys: readonly string[], target: string): boolean {
  if (!safeIsArray(keys)) return false;
  let len = 0;
  try {
    const rawLen = keys.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return false;
    }
    len = rawLen;
  } catch {
    return false;
  }
  let ownKeys: string[];
  try {
    ownKeys = Object.keys(keys);
  } catch {
    return false;
  }
  let visited = 0;
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i]!;
    if (!ARRAY_INDEX_RE.test(k)) continue;
    const idx = Number(k);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > MAX_VARIANT_KEYS) break;
    try {
      if (keys[idx] === target) return true;
    } catch {
      continue;
    }
  }
  return false;
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof onChange !== 'function') {
    return () => {};
  }
  try {
    window.addEventListener('popstate', onChange);
    window.addEventListener(VARIANT_EVENT, onChange);
  } catch {
    return () => {};
  }
  return () => {
    try {
      window.removeEventListener('popstate', onChange);
      window.removeEventListener(VARIANT_EVENT, onChange);
    } catch {
      // Ignore cleanup errors
    }
  };
}

function readVariantParam(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const search = window.location?.search;
    if (typeof search !== 'string' || search.length > MAX_SEARCH_LEN) {
      return null;
    }
    return cleanVariantKey(new URLSearchParams(search).get('v'));
  } catch {
    return null;
  }
}

function hasAnyVariantKeys(keys: readonly string[]): boolean {
  if (!safeIsArray(keys)) return false;
  try {
    return (
      typeof keys.length === 'number' &&
      Number.isSafeInteger(keys.length) &&
      keys.length > 0
    );
  } catch {
    return false;
  }
}

/**
 * Safely extracts own enumerable keys from a variant map, returning a stable
 * empty array reference when absent or hostile.
 */
export function extractVariantItemKeys(
  variantItems: Readonly<Record<string, unknown>> | undefined
): readonly string[] {
  if (!isPlainRecord(variantItems)) {
    return EMPTY_VARIANT_KEYS;
  }
  try {
    const keys = Object.keys(variantItems);
    return keys.length > 0 ? keys : EMPTY_VARIANT_KEYS;
  } catch {
    return EMPTY_VARIANT_KEYS;
  }
}

/**
 * Resolves the active variant item for multi-size Item pages so hero and
 * mobile dock controls follow `?v=` / `useSelectedVariant` identically.
 */
export function resolveActiveVariantItem<T>(
  fallbackItem: T,
  variantItems: Readonly<Record<string, T>> | undefined,
  selectedVariantKey: string
): T {
  if (!selectedVariantKey || !isPlainRecord(variantItems)) {
    return fallbackItem;
  }
  const picked = readSafeOwnProp(variantItems, selectedVariantKey);
  if (isPlainRecord(picked)) {
    return picked as T;
  }
  return fallbackItem;
}

/** The selected size: `?v=` when it names one of `keys`, else the default. */
export function useSelectedVariant(
  keys: readonly string[],
  defaultKey: string
): string {
  const safeDefault = typeof defaultKey === 'string' ? defaultKey : '';
  const active = hasAnyVariantKeys(keys);
  const requested = useSyncExternalStore(
    active ? subscribe : noopSubscribe,
    active ? readVariantParam : returnNull,
    returnNull
  );
  return active && requested && hasOwnVariantKey(keys, requested)
    ? requested
    : safeDefault;
}

/** Selects a size: rewrites `?v=` in place (no navigation, no new entry). */
export function selectVariant(key: string): void {
  if (typeof window === 'undefined') return;
  const clean = cleanVariantKey(key);
  if (!clean) return;
  try {
    const href = window.location?.href;
    if (typeof href !== 'string' || !href) return;
    const url = new URL(href);
    url.searchParams.set('v', clean);
    window.history.replaceState(window.history.state, '', url);
  } catch {
    // Ignore SecurityError or invalid URL in restricted/sandboxed contexts
  }
  try {
    window.dispatchEvent(new Event(VARIANT_EVENT));
  } catch {
    // Ignore dispatch errors
  }
}

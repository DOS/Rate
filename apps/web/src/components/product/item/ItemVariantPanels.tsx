'use client';

import { Fragment, type ReactNode } from 'react';
import { useSelectedVariant } from './selected-variant';

export interface VariantPanelEntry {
  readonly key: string;
  readonly node: ReactNode;
}

const MAX_VARIANT_PANELS = 500;
const MAX_VARIANT_KEY_LEN = 128;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;

export function isSafeVariantPanelKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!value || value.length > MAX_VARIANT_KEY_LEN) return false;
  if (
    value === '__proto__' ||
    value === 'constructor' ||
    value === 'prototype'
  ) {
    return false;
  }
  return !HAS_LONE_SURROGATE_RE.test(value) && !HAS_CONTROL_CHAR_RE.test(value);
}

/**
 * Extracts validated own panel entries using bounded own integer-key traversal,
 * guarding sparse arrays, revoked Proxies, throwing getters, and prototype keys.
 */
export function extractSafeVariantPanels(
  panels: unknown
): readonly VariantPanelEntry[] {
  let isArr = false;
  try {
    isArr = Array.isArray(panels);
  } catch {
    return [];
  }
  if (!isArr) return [];

  let len = 0;
  try {
    const rawLen = (panels as readonly unknown[]).length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return [];
    }
    len = rawLen;
  } catch {
    return [];
  }

  let ownKeys: string[];
  try {
    ownKeys = Object.keys(panels as object);
  } catch {
    return [];
  }

  const out: VariantPanelEntry[] = [];
  const seen = new Set<string>();
  let visited = 0;

  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i]!;
    if (!ARRAY_INDEX_RE.test(k)) continue;
    const idx = Number(k);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > MAX_VARIANT_PANELS) break;

    let entry: unknown;
    try {
      entry = (panels as readonly unknown[])[idx];
    } catch {
      continue;
    }
    if (typeof entry !== 'object' || entry === null) continue;

    let rawKey: unknown;
    let rawNode: unknown;
    try {
      if (!Object.hasOwn(entry, 'key') || !Object.hasOwn(entry, 'node')) {
        continue;
      }
      rawKey = (entry as Record<string, unknown>).key;
      rawNode = (entry as Record<string, unknown>).node;
    } catch {
      continue;
    }
    if (!isSafeVariantPanelKey(rawKey) || seen.has(rawKey)) continue;
    seen.add(rawKey);
    out.push({ key: rawKey, node: rawNode as ReactNode });
  }

  return out;
}

export function resolveVariantPanel(
  panels: readonly VariantPanelEntry[],
  selected: unknown,
  defaultKey: unknown
): VariantPanelEntry | null {
  const safeSelected = isSafeVariantPanelKey(selected) ? selected : '';
  const safeDefault = isSafeVariantPanelKey(defaultKey) ? defaultKey : '';
  let fallback: VariantPanelEntry | null = null;
  for (let i = 0; i < panels.length; i += 1) {
    const entry = panels[i]!;
    if (safeSelected && entry.key === safeSelected) return entry;
    if (safeDefault && !fallback && entry.key === safeDefault) {
      fallback = entry;
    }
  }
  return fallback;
}

/**
 * Shows the server-rendered panel of the selected size. The server renders
 * every size's panel; the static HTML holds the default one (#1154).
 */
export default function ItemVariantPanels({
  panels,
  defaultKey,
}: {
  panels: readonly { key: string; node: ReactNode }[];
  defaultKey: string;
}) {
  const safePanels = extractSafeVariantPanels(panels);
  const safeDefault = isSafeVariantPanelKey(defaultKey) ? defaultKey : '';
  const selected = useSelectedVariant(
    safePanels.map((p) => p.key),
    safeDefault
  );
  const panel = resolveVariantPanel(safePanels, selected, safeDefault);
  // Keyed per size, so a panel's own state (a chosen offer, a filter) does
  // not carry over to another size's data.
  return panel ? <Fragment key={panel.key}>{panel.node}</Fragment> : null;
}

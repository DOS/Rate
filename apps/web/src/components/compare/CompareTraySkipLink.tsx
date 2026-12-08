'use client';

import { useEffect, useState } from 'react';
import { getCompareTray, subscribeCompareTray } from './compare-tray';

const DEFAULT_TARGET_ID = 'rate-compare-tray';
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return end > 0 ? value.slice(0, end) : '';
}

export function sanitizeSkipLinkTargetId(
  value: unknown,
  fallback = DEFAULT_TARGET_ID
): string {
  if (typeof value !== 'string') return fallback;
  const bounded = value.length > 512 ? sliceUtf16Safe(value, 512) : value;
  // Strip lone UTF-16 surrogates BEFORE control chars so \uD800\u0000\uDC00
  // never coalesces into a surrogate pair.
  const cleaned = sliceUtf16Safe(
    bounded
      .replace(LONE_SURROGATE_RE, '')
      .replace(/\p{Cc}+/gu, '')
      .replace(/\s+/g, '')
      .replace(/^#+/, ''),
    128
  );
  return cleaned || fallback;
}

export function sanitizeSkipLinkLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  const bounded = value.length > 1024 ? sliceUtf16Safe(value, 1024) : value;
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, 200);
}

/**
 * A second skip link, shown on focus right after "skip to content" while the
 * comparison tray holds items: the tray sits at the foot of the page, so a
 * keyboard user would otherwise tab through the whole page to reach it
 * (DOS/Rate#2304). The label is passed in because pages render this without
 * a client message provider.
 */
export default function CompareTraySkipLink({
  label,
  targetId = DEFAULT_TARGET_ID,
}: {
  readonly label: string;
  readonly targetId?: string;
}) {
  const [hasItems, setHasItems] = useState(false);
  const safeTargetId = sanitizeSkipLinkTargetId(targetId);
  const safeLabel = sanitizeSkipLinkLabel(label);

  useEffect(() => {
    const sync = () => {
      try {
        const tray = getCompareTray();
        setHasItems(Array.isArray(tray) && tray.length > 0);
      } catch {
        setHasItems(false);
      }
    };
    sync();
    try {
      return subscribeCompareTray(sync);
    } catch {
      return undefined;
    }
  }, []);

  if (!hasItems) return null;
  return (
    <a
      href={`#${safeTargetId}`}
      className="rate-skip-link sr-only focus:not-sr-only focus:fixed! focus:top-[12px] focus:left-[12px] focus:z-[1000000] focus:rounded-[var(--rate-radius-btn)] focus:bg-[var(--rate-bg-dark)] focus:px-[16px] focus:py-[10px] focus:font-semibold focus:text-white focus:no-underline"
      data-testid="compare-tray-skip-link"
      onClick={(event) => {
        // The hash alone would leave focus where it was in some browsers.
        try {
          const target = document.getElementById(safeTargetId);
          if (target) {
            event.preventDefault();
            target.focus();
          }
        } catch {
          // Ignore DOM or focus errors in restricted environments.
        }
      }}
    >
      {safeLabel}
    </a>
  );
}

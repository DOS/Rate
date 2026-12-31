'use client';

import React, {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import ImagePlaceholder, {
  type ImagePlaceholderProps,
} from '@/components/elementary/ImagePlaceholder';
import { nextUnfailedImage } from '@/lib/image-placeholder';
import { isLikelyLogoImageUrl } from '@/lib/logo-image-url';
import { sizedStoreImageUrl } from '@/lib/store-image-url';

export interface ProductImageProps extends Omit<
  React.ImgHTMLAttributes<HTMLImageElement>,
  'src' | 'srcSet' | 'onError'
> {
  /** The first image to show; `srcSet` belongs to it. Empty or missing: the fallback. */
  readonly src?: string | null;
  readonly srcSet?: string;
  /** Other stored images of the same entity, tried in order when one fails to load. */
  readonly fallbackSrcs?: readonly string[];
  /** Shown when every image has failed (a store CDN answers 404 for a dropped image). */
  readonly fallback?: React.ReactNode;
  /** Primitive fallback props so Server Components need not serialize <ImagePlaceholder /> JSX across the RSC boundary. */
  readonly fallbackCategory?: ImagePlaceholderProps['category'];
  readonly fallbackEntityType?: ImagePlaceholderProps['entityType'];
  readonly fallbackSize?: ImagePlaceholderProps['size'];
  /** Notifies callers whenever the actively displayed image URL changes (including fallback or placeholder). */
  readonly onDisplaySrcChange?: (src: string | null) => void;
  /** Optional className applied when the actively displayed URL is an official/detected logo fallback (DOS/Rate#4750). */
  readonly logoClassName?: string;
  /** Official logo URL from metadata.image_source so opaque logo fallbacks switch to `logoClassName`. */
  readonly officialLogoUrl?: string | null;
  /** Target pixel width (including DPR) for CDN-side thumbnail resizing; original `src` is kept as the first fallback on error (DOS/Rate#4862). */
  readonly resizeWidth?: number;
}

/**
 * An image that gives way to its fallback instead of a broken-image icon
 * (DOS/Rate#2197). A server-rendered `<img>` can fail before React attaches `onError`, so the
 * effect also checks `complete && naturalWidth === 0` once mounted.
 */
const CONTROL_CHAR_RE = /\p{Cc}/u;
const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_IMAGE_URL_LEN = 2_048;
const MAX_SRCSET_LEN = 8_192;
export const MAX_FAILED_PRODUCT_IMAGE_URLS = 200;
export const FAILED_PRODUCT_IMAGE_TTL_MS = 5 * 60 * 1000;
const SRCSET_SPLIT_RE = /,(?=\s+\S|\s*(?:[a-z][a-z0-9+.-]*:|\/))/i;
const SRCSET_DESCRIPTOR_RE = /^(?:\d+(?:\.\d+)?x|[1-9]\d*w)$/;
const NUMERIC_DIM_STRING_RE = /^[+-]?(?:\d+(?:\.\d+)?|Infinity|NaN)$/i;

const failedImageUrlCache = new Map<string, number>();
const failedImageCacheListeners = new Set<() => void>();

function isBrowserEnv(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function subscribeFailedImageCache(listener: () => void): () => void {
  failedImageCacheListeners.add(listener);
  return () => {
    failedImageCacheListeners.delete(listener);
  };
}

function notifyFailedImageCacheListeners(): void {
  for (const listener of failedImageCacheListeners) {
    listener();
  }
}

function isFailedEntryFresh(url: string, now: number): boolean {
  const failedAt = failedImageUrlCache.get(url);
  return failedAt !== undefined && now - failedAt < FAILED_PRODUCT_IMAGE_TTL_MS;
}

/**
 * Returns whether a URL is currently memoized (and unexpired) in the bounded
 * client-only failed-image cache. Always returns false on the server.
 */
export function hasFailedProductImageUrl(
  url: unknown,
  now = Date.now()
): boolean {
  if (!isBrowserEnv()) return false;
  const safeUrl = sanitizeImageUrl(url);
  if (safeUrl === null) return false;
  const failedAt = failedImageUrlCache.get(safeUrl);
  if (failedAt === undefined) return false;
  if (now - failedAt >= FAILED_PRODUCT_IMAGE_TTL_MS) {
    failedImageUrlCache.delete(safeUrl);
    return false;
  }
  return true;
}

/**
 * Records a broken image URL in the bounded client-only cache (LRU-ordered,
 * capped at `MAX_FAILED_PRODUCT_IMAGE_URLS`, expiring after
 * `FAILED_PRODUCT_IMAGE_TTL_MS`) and notifies mounted listeners so sibling
 * instances skip straight to their next fallback. No-op on the server or
 * while offline.
 */
export function rememberFailedProductImageUrl(
  url: unknown,
  now = Date.now()
): void {
  if (!isBrowserEnv() || isBrowserOffline()) return;
  const safeUrl = sanitizeImageUrl(url);
  if (safeUrl === null) return;
  if (failedImageUrlCache.has(safeUrl)) {
    const prev = failedImageUrlCache.get(safeUrl)!;
    failedImageUrlCache.delete(safeUrl);
    failedImageUrlCache.set(safeUrl, now);
    if (now - prev >= FAILED_PRODUCT_IMAGE_TTL_MS) {
      notifyFailedImageCacheListeners();
    }
    return;
  }
  while (failedImageUrlCache.size >= MAX_FAILED_PRODUCT_IMAGE_URLS) {
    const oldest = failedImageUrlCache.keys().next().value;
    if (oldest === undefined) break;
    failedImageUrlCache.delete(oldest);
  }
  failedImageUrlCache.set(safeUrl, now);
  notifyFailedImageCacheListeners();
}

/** Clears the client-only failed-image cache (intended for unit tests). */
export function clearFailedProductImageUrls(): void {
  if (failedImageUrlCache.size === 0) return;
  failedImageUrlCache.clear();
  notifyFailedImageCacheListeners();
}

export interface LoadedProductImageState {
  readonly src: string | null;
  readonly url: string;
}

/**
 * Returns the instance's loaded URL only when it belongs to the currently
 * requested source so a reused unkeyed ProductImage never sticks to a previous
 * selection (e.g. switching thumbnails in ProductHeroGallery).
 */
export function resolveScopedLoadedProductImageUrl(
  loaded: LoadedProductImageState | null,
  requestedSrc: string | null
): string | null {
  if (!loaded || requestedSrc === null) return null;
  return loaded.src === requestedSrc ? loaded.url : null;
}

/**
 * Picks the first candidate not rejected locally or by a fresh entry in the
 * client-only failed-URL cache. Falls back to `nextUnfailedImage` outside a
 * browser env.
 */
export function pickClientProductImageCandidate(
  candidates: readonly string[],
  failed: readonly string[],
  now = Date.now(),
  loadedUrl?: string | null
): string | null {
  if (!isBrowserEnv()) {
    return nextUnfailedImage(candidates, failed);
  }
  if (
    loadedUrl &&
    candidates.includes(loadedUrl) &&
    !failed.includes(loadedUrl)
  ) {
    return loadedUrl;
  }
  for (const candidate of candidates) {
    if (!failed.includes(candidate) && !isFailedEntryFresh(candidate, now)) {
      return candidate;
    }
  }
  return null;
}

function sanitizeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_CHAR_GLOBAL_RE, '');
}

function sanitizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = sanitizeText(value);
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_IMAGE_URL_LEN * 2 ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    CONTROL_CHAR_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_IMAGE_URL_LEN ||
    /\s/.test(trimmed) ||
    trimmed.includes('\\')
  ) {
    return null;
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return null;
    try {
      const parsed = new URL(trimmed, 'https://rate.invalid');
      if (
        parsed.origin !== 'https://rate.invalid' ||
        parsed.username !== '' ||
        parsed.password !== ''
      ) {
        return null;
      }
      return trimmed;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '' || !parsed.hostname) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

function sanitizeSrcSet(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (
    raw.length === 0 ||
    raw.length > MAX_SRCSET_LEN ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    CONTROL_CHAR_RE.test(raw)
  ) {
    return undefined;
  }
  const safeParts: string[] = [];
  for (const entry of raw.split(SRCSET_SPLIT_RE)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    if (tokens.length === 0 || tokens.length > 2) continue;
    const url = sanitizeImageUrl(tokens[0]);
    if (!url) continue;
    if (tokens.length === 2) {
      const descriptor = tokens[1]!;
      if (!SRCSET_DESCRIPTOR_RE.test(descriptor)) continue;
      safeParts.push(`${url} ${descriptor}`);
    } else {
      safeParts.push(url);
    }
  }
  return safeParts.length > 0 ? safeParts.join(', ') : undefined;
}

function sanitizeDimensionAttr(value: unknown): number | string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0) || value <= 0) {
      return undefined;
    }
    return value;
  }
  if (typeof value === 'string') {
    const cleaned = sanitizeText(value).trim();
    if (!cleaned) return undefined;
    if (NUMERIC_DIM_STRING_RE.test(cleaned)) {
      const parsed = Number(cleaned);
      if (!Number.isFinite(parsed) || Object.is(parsed, -0) || parsed <= 0) {
        return undefined;
      }
      return cleaned;
    }
    return cleaned.startsWith('-') ? undefined : cleaned;
  }
  return undefined;
}

function sanitizeStyleDimensions(
  style: React.CSSProperties | undefined
): React.CSSProperties | undefined {
  if (!style || typeof style !== 'object') return undefined;
  let changed = false;
  const next: React.CSSProperties = { ...style };
  for (const key of ['width', 'height'] as const) {
    const dim = next[key];
    if (typeof dim === 'number') {
      if (!Number.isFinite(dim) || Object.is(dim, -0) || dim < 0) {
        delete next[key];
        changed = true;
      }
    }
  }
  return changed ? next : style;
}

export interface ResolvedProductImageCandidates {
  readonly safeSrc: string | null;
  readonly safeResizedPrimary: string | null;
  readonly candidates: readonly string[];
}

export function resolveProductImageCandidates(
  src: unknown,
  fallbackSrcs?: readonly unknown[],
  resizeWidth?: unknown
): ResolvedProductImageCandidates {
  const safeSrc = sanitizeImageUrl(src);
  const safeFallbackSrcs = Array.isArray(fallbackSrcs)
    ? fallbackSrcs
        .map((url) => sanitizeImageUrl(url))
        .filter((url): url is string => url !== null)
    : [];
  const safeResizeWidth =
    typeof resizeWidth === 'number' &&
    Number.isFinite(resizeWidth) &&
    resizeWidth > 0
      ? resizeWidth
      : undefined;
  const resizedPrimaryRaw =
    safeSrc && safeResizeWidth !== undefined
      ? sizedStoreImageUrl(safeSrc, safeResizeWidth)
      : null;
  const safeResizedPrimary =
    resizedPrimaryRaw && resizedPrimaryRaw !== safeSrc
      ? sanitizeImageUrl(resizedPrimaryRaw)
      : null;
  const candidates = safeSrc
    ? safeResizedPrimary
      ? [
          safeResizedPrimary,
          safeSrc,
          ...safeFallbackSrcs.filter(
            (url) => url !== safeSrc && url !== safeResizedPrimary
          ),
        ]
      : [safeSrc, ...safeFallbackSrcs]
    : safeFallbackSrcs;
  return { safeSrc, safeResizedPrimary, candidates };
}

export default function ProductImage({
  src,
  srcSet,
  fallbackSrcs = [],
  fallback,
  fallbackCategory,
  fallbackEntityType,
  fallbackSize,
  onDisplaySrcChange,
  logoClassName,
  officialLogoUrl,
  resizeWidth,
  ...imgProps
}: ProductImageProps) {
  const [failed, setFailed] = useState<readonly string[]>([]);
  const [loaded, setLoaded] = useState<LoadedProductImageState | null>(null);
  // When a `srcSet` entry fails (e.g. a CDN-resized hero rendition), drop
  // `srcSet` first and retry the original `src` before advancing to fallbacks.
  const [srcSetFailedFor, setSrcSetFailedFor] = useState<string | null>(null);
  const ref = useRef<HTMLImageElement>(null);
  const { safeSrc, safeResizedPrimary, candidates } =
    resolveProductImageCandidates(src, fallbackSrcs, resizeWidth);
  const requestedSrc = safeSrc ?? candidates[0] ?? null;
  const loadedUrl = resolveScopedLoadedProductImageUrl(loaded, requestedSrc);
  // Server and initial hydration use `nextUnfailedImage` deterministically;
  // post-mount client renders skip URLs already recorded in the failed cache,
  // while preserving an instance's already-loaded healthy URL for the same
  // requested source.
  const current = useSyncExternalStore(
    subscribeFailedImageCache,
    () =>
      pickClientProductImageCandidate(candidates, failed, undefined, loadedUrl),
    () => nextUnfailedImage(candidates, failed)
  );
  const safeSrcSet =
    current !== null && current === safeSrc && srcSetFailedFor !== safeSrc
      ? sanitizeSrcSet(srcSet)
      : undefined;

  useEffect(() => {
    onDisplaySrcChange?.(current);
  }, [current, onDisplaySrcChange]);

  useEffect(() => {
    const el = ref.current;
    if (!current || !el || !el.complete) return;
    if (el.naturalWidth > 0) {
      setLoaded((prev) =>
        prev?.src === requestedSrc && prev.url === current
          ? prev
          : { src: requestedSrc, url: current }
      );
    } else if (el.naturalWidth === 0) {
      if (safeSrcSet) {
        setSrcSetFailedFor(current);
        setLoaded((prev) => (prev?.url === current ? null : prev));
      } else {
        rememberFailedProductImageUrl(current);
        setFailed((prev) =>
          prev.includes(current) ? prev : [...prev, current]
        );
        setLoaded((prev) => (prev?.url === current ? null : prev));
      }
    }
  }, [current, requestedSrc, safeSrcSet]);

  const trimmedOfficialLogo =
    typeof officialLogoUrl === 'string' ? officialLogoUrl.trim() : '';
  const isDisplayedLogo =
    Boolean(logoClassName) &&
    current !== null &&
    (isLikelyLogoImageUrl(current) ||
      (current === safeResizedPrimary &&
        safeSrc !== null &&
        isLikelyLogoImageUrl(safeSrc)) ||
      (trimmedOfficialLogo !== '' &&
        (current.trim() === trimmedOfficialLogo ||
          (current === safeResizedPrimary &&
            safeSrc !== null &&
            safeSrc.trim() === trimmedOfficialLogo))));
  const safeClassName = sanitizeOptionalText(
    isDisplayedLogo ? logoClassName : imgProps.className
  );
  const safeStyle = sanitizeStyleDimensions(imgProps.style);

  if (current === null) {
    if (fallback !== undefined) return <>{fallback}</>;
    const placeholder = (
      <ImagePlaceholder
        category={fallbackCategory}
        entityType={fallbackEntityType}
        size={fallbackSize}
      />
    );
    if (
      fallbackSize === 'fill' &&
      typeof safeStyle?.width === 'number' &&
      safeStyle.width > 0 &&
      typeof safeStyle?.height === 'number' &&
      safeStyle.height > 0
    ) {
      return (
        <span
          className={`${safeClassName ? `${safeClassName} ` : ''}inline-flex items-center justify-center`}
          style={{ width: safeStyle.width, height: safeStyle.height }}
        >
          {placeholder}
        </span>
      );
    }
    return placeholder;
  }
  const handleLoad = (event: React.SyntheticEvent<HTMLImageElement>) => {
    setLoaded((prev) =>
      prev?.src === requestedSrc && prev.url === current
        ? prev
        : { src: requestedSrc, url: current }
    );
    imgProps.onLoad?.(event);
  };
  const markFailed = () => {
    if (safeSrcSet) {
      setSrcSetFailedFor(current);
      setLoaded((prev) => (prev?.url === current ? null : prev));
    } else {
      rememberFailedProductImageUrl(current);
      setFailed((prev) => (prev.includes(current) ? prev : [...prev, current]));
      setLoaded((prev) => (prev?.url === current ? null : prev));
    }
  };
  const safeAlt = sanitizeText(imgProps.alt ?? '');
  const safeTitle = sanitizeOptionalText(imgProps.title);
  const safeWidth = sanitizeDimensionAttr(imgProps.width);
  const safeHeight = sanitizeDimensionAttr(imgProps.height);
  return (
    <img
      {...imgProps}
      // Marks a catalogue picture (a photo or an official logo): the dark theme sets it on a
      // light neutral ground (_theme.scss), so a dark logo is never lost on a dark tile.
      data-rate-image=""
      alt={safeAlt}
      title={safeTitle}
      className={safeClassName}
      width={safeWidth}
      height={safeHeight}
      style={safeStyle}
      key={safeSrcSet ? `${current}|srcset` : current}
      ref={ref}
      srcSet={safeSrcSet}
      src={current}
      onLoad={handleLoad}
      onError={markFailed}
    />
  );
}

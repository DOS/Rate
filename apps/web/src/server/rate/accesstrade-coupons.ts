import 'server-only';
import {
  buildAffiliateOutboundLink,
  type AffiliateEnvConfig,
} from '@/lib/affiliate-outbound';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import type { LiveCouponItem } from '@/lib/live-coupons';

export type { LiveCouponItem };

const ACCESSTRADE_OFFERS_URLS: readonly string[] = [
  'https://api.accesstrade.vn/v1/offers_informations?limit=30',
  'https://api.accesstrade.vn/v1/offers_informations?domain=tiki.vn&limit=10',
];
const FETCH_TIMEOUT_MS = 4_000;
const REVALIDATE_SECONDS = 900;
export const MAX_ACCESSTRADE_RESPONSE_BYTES = 512 * 1024;
const ABORTED_READ = Symbol('aborted_read');

function noop(): void {}

async function readBoundedJsonResponse(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly aborted: boolean }
> {
  if (signal?.aborted) {
    cancelUnreadResponseBody(response);
    return { ok: false, aborted: true };
  }

  let rawContentLength: string | null = null;
  try {
    rawContentLength = response.headers?.get?.('content-length') ?? null;
  } catch {
    rawContentLength = null;
  }
  if (typeof rawContentLength === 'string' && rawContentLength.trim() !== '') {
    const declared = Number(rawContentLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      cancelUnreadResponseBody(response);
      return { ok: false, aborted: false };
    }
  }

  let body: ReadableStream<Uint8Array> | null | undefined;
  try {
    body = response.body;
  } catch {
    body = null;
  }

  if (body != null) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      if (typeof body.getReader !== 'function') {
        cancelUnreadResponseBody(response);
        return { ok: false, aborted: false };
      }
      reader = body.getReader();
      if (!reader || typeof reader.read !== 'function') {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(response);
        return { ok: false, aborted: false };
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(response);
      return { ok: false, aborted: false };
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    let onAbort: (() => void) | null = null;
    const abortPromise: Promise<typeof ABORTED_READ> | null = signal
      ? new Promise<typeof ABORTED_READ>((resolve) => {
          if (signal.aborted) {
            resolve(ABORTED_READ);
            return;
          }
          onAbort = () => {
            cancelOnce();
            resolve(ABORTED_READ);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        if (signal?.aborted) {
          cancelOnce();
          return { ok: false, aborted: true };
        }
        const readPromise = Promise.resolve(reader.read());
        if (abortPromise) {
          readPromise.then(noop, noop);
        }
        const raced = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (raced === ABORTED_READ || signal?.aborted) {
          cancelOnce();
          return { ok: false, aborted: true };
        }
        if (typeof raced !== 'object' || raced === null) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        if (raced.done) break;
        const chunk = raced.value;
        if (!(chunk instanceof Uint8Array)) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        totalBytes += chunkLen;
        if (totalBytes > maxBytes) {
          cancelOnce();
          return { ok: false, aborted: false };
        }
        chunks.push(chunk);
      }
    } catch {
      cancelOnce();
      return { ok: false, aborted: Boolean(signal?.aborted) };
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      releaseStreamReaderLockBestEffort(reader);
    }

    if (signal?.aborted) {
      return { ok: false, aborted: true };
    }
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return {
        ok: true,
        value: JSON.parse(new TextDecoder().decode(combined)) as unknown,
      };
    } catch {
      return { ok: false, aborted: false };
    }
  }

  let onAbortText: (() => void) | null = null;
  const abortTextPromise: Promise<typeof ABORTED_READ> | null = signal
    ? new Promise<typeof ABORTED_READ>((resolve) => {
        if (signal.aborted) {
          resolve(ABORTED_READ);
          return;
        }
        onAbortText = () => {
          resolve(ABORTED_READ);
        };
        signal.addEventListener('abort', onAbortText, { once: true });
      })
    : null;

  try {
    if (typeof response.text !== 'function') {
      return { ok: false, aborted: false };
    }
    const textPromise = Promise.resolve(response.text());
    if (abortTextPromise) {
      textPromise.then(noop, noop);
    }
    const raced = abortTextPromise
      ? await Promise.race([textPromise, abortTextPromise])
      : await textPromise;
    if (raced === ABORTED_READ || signal?.aborted) {
      return { ok: false, aborted: true };
    }
    if (typeof raced !== 'string') {
      return { ok: false, aborted: false };
    }
    if (new TextEncoder().encode(raced).byteLength > maxBytes) {
      return { ok: false, aborted: false };
    }
    return {
      ok: true,
      value: JSON.parse(raced) as unknown,
    };
  } catch {
    return { ok: false, aborted: Boolean(signal?.aborted) };
  } finally {
    if (signal && onAbortText) {
      signal.removeEventListener('abort', onAbortText);
    }
  }
}

const DOMAIN_STORE_LABELS: Readonly<Record<string, string>> = {
  'shopee.vn': 'Shopee',
  'tiki.vn': 'Tiki',
  'lazada.vn': 'Lazada',
  'cellphones.com.vn': 'CellphoneS',
  'fptshop.com.vn': 'FPT Shop',
  'concung.com': 'Con Cưng',
  'thegioididong.com': 'Thế Giới Di Động',
  'dienmayxanh.com': 'Điện Máy Xanh',
  'hasaki.vn': 'Hasaki',
  'acfc.com.vn': 'ACFC',
};

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeSafeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.includes(':') ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host)
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseEndDateUtc(raw: unknown): Date | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (ymd) {
    const y = Number(ymd[1]);
    const m = Number(ymd[2]);
    const d = Number(ymd[3]);
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d, 23, 59, 59));
    if (
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() !== m - 1 ||
      dt.getUTCDate() !== d
    ) {
      return null;
    }
    return dt;
  }
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) ? new Date(parsedMs) : null;
}

function formatDateDdMmYyyy(dt: Date): string {
  const day = String(dt.getUTCDate()).padStart(2, '0');
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const year = String(dt.getUTCFullYear());
  return `${day}/${month}/${year}`;
}

function resolveStoreName(domain: string): string {
  const clean = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  return DOMAIN_STORE_LABELS[clean] ?? (clean || domain);
}

function resolveCouponOutboundUrl(
  domain: string,
  safeLink: string | null,
  safeAffLink: string | null,
  affiliateEnv?: AffiliateEnvConfig
): string | null {
  const cleanDomain = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');

  // Priority 1: For Shopee coupons, route clean Shopee URL through Tier 1 Shopee Direct Affiliate
  // and NEVER fall back to Accesstrade aff_link when clean link is absent.
  if (cleanDomain === 'shopee.vn' || cleanDomain.endsWith('.shopee.vn')) {
    if (!safeLink) return null;
    const direct = buildAffiliateOutboundLink(safeLink, {
      placement: 'deals_coupon',
      env: affiliateEnv,
    });
    return direct.href;
  }

  // Priority 2: For other stores, route through our 3-tier affiliate router first, else Accesstrade aff_link
  if (safeLink) {
    const routed = buildAffiliateOutboundLink(safeLink, {
      placement: 'deals_coupon',
      env: affiliateEnv,
    });
    if (routed.isAffiliate) return routed.href;
  }

  return safeAffLink ?? safeLink;
}

export function parseAccesstradeCouponsPayload(
  payload: unknown,
  options: {
    now?: Date;
    limit?: number;
    affiliateEnv?: AffiliateEnvConfig;
  } = {}
): LiveCouponItem[] {
  if (!payload || typeof payload !== 'object') return [];
  const rawList = (payload as { data?: unknown }).data;
  if (!Array.isArray(rawList)) return [];

  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(40, options.limit ?? 18));
  const seen = new Set<string>();
  const results: LiveCouponItem[] = [];

  for (const entry of rawList) {
    if (results.length >= limit) break;
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const domain = cleanText(r.domain, 128)
      .toLowerCase()
      .replace(/^www\./, '');
    if (!domain) continue;

    const endDate = parseEndDateUtc(r.end_time);
    if (endDate && endDate.getTime() < now.getTime()) continue;

    const safeLink = sanitizeSafeHttpUrl(r.link);
    const safeAffLink = sanitizeSafeHttpUrl(r.aff_link);
    const outboundUrl = resolveCouponOutboundUrl(
      domain,
      safeLink,
      safeAffLink,
      options.affiliateEnv
    );
    if (!outboundUrl) continue;

    const offerId =
      typeof r.id === 'number' ? String(r.id) : cleanText(r.id, 128);
    const fallbackContent = cleanText(r.content, 240);
    const rawCoupons = Array.isArray(r.coupons) ? r.coupons : [];

    for (const rawCoupon of rawCoupons) {
      if (results.length >= limit) break;
      if (!rawCoupon || typeof rawCoupon !== 'object') continue;
      const cr = rawCoupon as Record<string, unknown>;
      const code = cleanText(cr.coupon_code ?? cr.code, 48).toUpperCase();
      if (!code || code.length < 3) continue;

      const desc = cleanText(cr.coupon_desc ?? cr.desc, 220) || fallbackContent;
      if (!desc) continue;

      const dedupeKey = `${domain}|${code}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      results.push({
        id: `${offerId || domain}-${code}`,
        domain,
        storeName: resolveStoreName(domain),
        code,
        description: desc,
        outboundUrl,
        expiresDateLabel: endDate ? formatDateDdMmYyyy(endDate) : null,
      });
    }
  }

  return results;
}

function mergeInterleavedCoupons(
  buckets: ReadonlyArray<readonly LiveCouponItem[]>,
  limit: number
): LiveCouponItem[] {
  const maxItems = Math.max(1, Math.min(40, limit));
  const seen = new Set<string>();
  const merged: LiveCouponItem[] = [];
  const cursors = buckets.map(() => 0);

  while (merged.length < maxItems) {
    let progressed = false;
    for (let i = 0; i < buckets.length && merged.length < maxItems; i += 1) {
      const list = buckets[i]!;
      while (cursors[i]! < list.length) {
        const item = list[cursors[i]!]!;
        cursors[i]! += 1;
        const key = `${item.domain}|${item.code}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
        progressed = true;
        break;
      }
    }
    if (!progressed) break;
  }

  return merged;
}

export async function getCachedLiveCoupons(
  options: {
    limit?: number;
    fetchFn?: typeof fetch;
    apiKey?: string;
    affiliateEnv?: AffiliateEnvConfig;
    timeoutMs?: number;
  } = {}
): Promise<LiveCouponItem[]> {
  const apiKey = (
    options.apiKey ??
    process.env.ACCESSTRADE_API_KEY ??
    ''
  ).trim();
  if (!apiKey) return [];

  const limit = Math.max(1, Math.min(40, options.limit ?? 18));
  const fetchImpl = options.fetchFn ?? fetch;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.min(10_000, Math.max(10, Math.floor(options.timeoutMs)))
      : FETCH_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    const settled = await Promise.allSettled(
      ACCESSTRADE_OFFERS_URLS.map(async (url) => {
        const response = await fetchImpl(url, {
          method: 'GET',
          redirect: 'error',
          headers: {
            Authorization: `Token ${apiKey}`,
            Accept: 'application/json',
          },
          signal,
          next: { revalidate: REVALIDATE_SECONDS },
        } as RequestInit);

        if (!response.ok) {
          cancelUnreadResponseBody(response);
          return [] as LiveCouponItem[];
        }
        const bodyRead = await readBoundedJsonResponse(
          response,
          MAX_ACCESSTRADE_RESPONSE_BYTES,
          signal
        );
        if (!bodyRead.ok) {
          return [] as LiveCouponItem[];
        }
        return parseAccesstradeCouponsPayload(bodyRead.value, {
          limit,
          affiliateEnv: options.affiliateEnv,
        });
      })
    );

    const buckets = settled
      .filter(
        (res): res is PromiseFulfilledResult<LiveCouponItem[]> =>
          res.status === 'fulfilled' && res.value.length > 0
      )
      .map((res) => res.value);

    return mergeInterleavedCoupons(buckets, limit);
  } catch {
    return [];
  }
}

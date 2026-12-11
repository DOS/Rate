export const SOCIAL_SOURCE_PLATFORMS = [
  'youtube',
  'tinhte',
  'voz',
  'reddit',
  'otofun',
  'facebook',
  'tiktok',
  'threads',
  'other',
] as const;

export type SocialSourcePlatform = (typeof SOCIAL_SOURCE_PLATFORMS)[number];

export type SocialSentiment = 'pro' | 'con' | 'mixed' | 'warning' | 'neutral';

export interface SocialHighlightItem {
  source_platform: SocialSourcePlatform;
  source_kind: string;
  sentiment: SocialSentiment;
  ai_rating_5: number;
  ai_summary: string;
  canonical_url: string;
}

export interface SocialRecurringWarning {
  tag: string;
  count: number;
}

export interface ProductSocialSummary {
  master_product_id: string;
  social_review_count: number;
  social_rating_weighted: number;
  social_weight_total: number;
  source_breakdown: Record<string, number>;
  criteria_averages: Record<string, number>;
  top_highlights: SocialHighlightItem[];
  recurring_warnings: SocialRecurringWarning[];
}

export const COMMUNITY_SOCIAL_WARNING_MIN_SOURCES = 3;

const ALLOWED_COMMUNITY_SOCIAL_DOMAINS: ReadonlyArray<{
  suffix: string;
  platform: SocialSourcePlatform;
}> = [
  { suffix: 'youtube.com', platform: 'youtube' },
  { suffix: 'youtu.be', platform: 'youtube' },
  { suffix: 'tinhte.vn', platform: 'tinhte' },
  { suffix: 'voz.vn', platform: 'voz' },
  { suffix: 'reddit.com', platform: 'reddit' },
  { suffix: 'redd.it', platform: 'reddit' },
  { suffix: 'otofun.net', platform: 'otofun' },
  { suffix: 'facebook.com', platform: 'facebook' },
  { suffix: 'fb.watch', platform: 'facebook' },
  { suffix: 'tiktok.com', platform: 'tiktok' },
  { suffix: 'threads.net', platform: 'threads' },
];

const TRACKING_PARAMS: ReadonlySet<string> = new Set([
  'fbclid',
  'gclid',
  'igshid',
  'si',
  'feature',
  'ref',
  'ref_src',
  'ref_url',
  'pp',
  'ab_channel',
  'is_from_webapp',
  'sender_device',
  'share_id',
  'share_app_id',
]);

const PLATFORM_SET: ReadonlySet<string> = new Set(SOCIAL_SOURCE_PLATFORMS);
const SENTIMENT_SET: ReadonlySet<string> = new Set([
  'pro',
  'con',
  'mixed',
  'warning',
  'neutral',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

export function normalizeCommunitySocialUrl(rawUrl: string): {
  canonicalUrl: string;
  sourcePlatform: SocialSourcePlatform;
} | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length < 12 || trimmed.length > 1000) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || !/^[a-z0-9.-]+$/.test(host) || host.includes('..')) return null;

  let matchedPlatform: SocialSourcePlatform | null = null;
  for (const entry of ALLOWED_COMMUNITY_SOCIAL_DOMAINS) {
    if (host === entry.suffix || host.endsWith(`.${entry.suffix}`)) {
      matchedPlatform = entry.platform;
      break;
    }
  }
  if (!matchedPlatform) return null;

  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    const lk = key.toLowerCase();
    if (lk.startsWith('utm_') || TRACKING_PARAMS.has(lk)) {
      parsed.searchParams.delete(key);
    }
  }

  let canonicalUrl: string;
  if (matchedPlatform === 'youtube') {
    let videoId: string | null = null;
    if (host === 'youtu.be') {
      videoId = parsed.pathname.split('/').filter(Boolean)[0] ?? null;
    } else if (parsed.pathname.startsWith('/shorts/')) {
      videoId = parsed.pathname.split('/').filter(Boolean)[1] ?? null;
    } else if (parsed.pathname === '/watch') {
      videoId = parsed.searchParams.get('v');
    }
    if (videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
    } else {
      parsed.searchParams.sort();
      canonicalUrl = parsed.toString();
    }
  } else {
    parsed.searchParams.sort();
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    }
    canonicalUrl = parsed.toString();
  }

  if (canonicalUrl.length > 1000) return null;
  return { canonicalUrl, sourcePlatform: matchedPlatform };
}

export function parseProductSocialSummaryRow(
  row: unknown
): ProductSocialSummary | null {
  if (!isPlainRecord(row)) return null;
  const masterId =
    typeof row.master_product_id === 'string'
      ? row.master_product_id.trim()
      : '';
  if (!masterId) return null;

  const count = Number(row.social_review_count);
  const rating = Number(row.social_rating_weighted);
  const weightTotal = Number(row.social_weight_total);
  if (
    !Number.isFinite(count) ||
    count <= 0 ||
    !Number.isFinite(rating) ||
    rating < 1 ||
    rating > 5 ||
    !Number.isFinite(weightTotal) ||
    weightTotal <= 0
  ) {
    return null;
  }

  const sourceBreakdown: Record<string, number> = {};
  if (isPlainRecord(row.source_breakdown)) {
    for (const [k, v] of Object.entries(row.source_breakdown)) {
      const n = Number(v);
      if (PLATFORM_SET.has(k) && Number.isFinite(n) && n > 0) {
        sourceBreakdown[k] = Math.floor(n);
      }
    }
  }

  const criteriaAverages: Record<string, number> = {};
  if (isPlainRecord(row.criteria_averages)) {
    for (const [k, v] of Object.entries(row.criteria_averages)) {
      const n = Number(v);
      if (
        /^[a-z_]{2,32}$/.test(k) &&
        Number.isFinite(n) &&
        n >= 1 &&
        n <= 5
      ) {
        criteriaAverages[k] = Number(n.toFixed(2));
      }
    }
  }

  const topHighlights: SocialHighlightItem[] = [];
  if (Array.isArray(row.top_highlights)) {
    for (const item of row.top_highlights) {
      if (!isPlainRecord(item)) continue;
      const platform =
        typeof item.source_platform === 'string' &&
        PLATFORM_SET.has(item.source_platform)
          ? (item.source_platform as SocialSourcePlatform)
          : 'other';
      const sentiment =
        typeof item.sentiment === 'string' && SENTIMENT_SET.has(item.sentiment)
          ? (item.sentiment as SocialSentiment)
          : 'neutral';
      const summary =
        typeof item.ai_summary === 'string' ? item.ai_summary.trim() : '';
      const url =
        typeof item.canonical_url === 'string' ? item.canonical_url.trim() : '';
      const itemRating = Number(item.ai_rating_5);
      let safeHttpsUrl = false;
      try {
        const parsedHighlightUrl = new URL(url);
        safeHttpsUrl =
          parsedHighlightUrl.protocol === 'https:' &&
          !parsedHighlightUrl.username &&
          !parsedHighlightUrl.password;
      } catch {
        safeHttpsUrl = false;
      }
      if (
        !summary ||
        !safeHttpsUrl ||
        !Number.isFinite(itemRating) ||
        itemRating < 1 ||
        itemRating > 5
      ) {
        continue;
      }
      topHighlights.push({
        source_platform: platform,
        source_kind:
          typeof item.source_kind === 'string'
            ? item.source_kind
            : 'social_post',
        sentiment,
        ai_rating_5: Number(itemRating.toFixed(2)),
        ai_summary: summary.slice(0, 400),
        canonical_url: url,
      });
      if (topHighlights.length >= 6) break;
    }
  }

  const recurringWarnings: SocialRecurringWarning[] = [];
  if (Array.isArray(row.recurring_warnings)) {
    for (const w of row.recurring_warnings) {
      if (!isPlainRecord(w)) continue;
      const tag = typeof w.tag === 'string' ? w.tag.trim() : '';
      const cnt = Number(w.count);
      if (
        tag &&
        Number.isFinite(cnt) &&
        cnt >= COMMUNITY_SOCIAL_WARNING_MIN_SOURCES
      ) {
        recurringWarnings.push({ tag, count: Math.floor(cnt) });
      }
    }
  }

  return {
    master_product_id: masterId,
    social_review_count: Math.floor(count),
    social_rating_weighted: Number(rating.toFixed(2)),
    social_weight_total: Number(weightTotal.toFixed(3)),
    source_breakdown: sourceBreakdown,
    criteria_averages: criteriaAverages,
    top_highlights: topHighlights,
    recurring_warnings: recurringWarnings,
  };
}

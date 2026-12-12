export const REVIEW_REQUEST_SORTS = [
  'hot',
  'bounty',
  'newest',
  'answered',
] as const;

export type ReviewRequestSort = (typeof REVIEW_REQUEST_SORTS)[number];

export type ReviewRequestStatus = 'open' | 'fulfilled' | 'closed';

export interface PublicReviewerProfileSummary {
  readonly id: string;
  readonly slug: string;
  readonly display_name: string;
  readonly rank_tier: string;
  readonly level: number;
  readonly identity_level: string;
}

export interface ReviewRequestItem {
  readonly id: string;
  readonly requester_profile_id: string | null;
  readonly item_id: string | null;
  readonly requested_title: string;
  readonly source_url: string | null;
  readonly source_hostname: string | null;
  readonly category_slug: string | null;
  readonly question_note: string | null;
  readonly bounty_rate: number;
  readonly watcher_count: number;
  readonly status: ReviewRequestStatus;
  readonly fulfilled_review_id: string | null;
  readonly fulfilled_rating_5?: number | null;
  readonly created_at: string;
  readonly requester: PublicReviewerProfileSummary | null;
}

export interface ParsedRequestSourceUrl {
  readonly url: string;
  readonly hostname: string;
  readonly suggestedTitle: string;
}

export interface SanitizedCreateReviewRequestInput {
  readonly requested_title: string;
  readonly source_url: string | null;
  readonly source_hostname: string | null;
  readonly item_id: string | null;
  readonly category_slug: string | null;
  readonly question_note: string | null;
  readonly bounty_rate: number;
}

export type SanitizeRequestInputResult =
  | { readonly ok: true; readonly data: SanitizedCreateReviewRequestInput }
  | { readonly ok: false; readonly error: string };

export const MAX_REQUEST_TITLE_LENGTH = 200;
export const MIN_REQUEST_TITLE_LENGTH = 2;
export const MAX_REQUEST_NOTE_LENGTH = 1000;
export const MAX_REQUEST_URL_LENGTH = 2048;
export const MIN_REQUEST_BOUNTY = 0;
export const MAX_REQUEST_BOUNTY = 1000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CATEGORY_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const IPV4_DOTTED_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const PURE_INTEGER_HOST_RE = /^(?:\d+|0x[0-9a-f]+)$/i;
const BLOCKED_HOST_SUFFIX_RE =
  /\.(?:localhost|local|internal|localdomain|home\.arpa)$/i;
const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_OBJECT_KEYS.has(key)) return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

export function isValidUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 36 &&
    UUID_RE.test(value.trim())
  );
}

function isBlockedIpv4(host: string): boolean {
  const match = IPV4_DOTTED_RE.exec(host);
  if (!match) return false;
  const parts = [match[1]!, match[2]!, match[3]!, match[4]!];
  // Reject octal/leading-zero IPv4 notations like 0177.0.0.1
  if (parts.some((p) => p.length > 1 && p.startsWith('0'))) {
    return true;
  }
  const octets = parts.map((p) => Number(p));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = octets as [number, number, number, number];
  // 0.0.0.0/8 (unspecified), 10.0.0.0/8 (RFC1918), 100.64.0.0/10 (CGNAT),
  // 127.0.0.0/8 (loopback), 169.254.0.0/16 (link-local/metadata),
  // 172.16.0.0/12 (RFC1918), 192.168.0.0/16 (RFC1918), 224.0.0.0/4+ (multicast/reserved)
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isBlockedHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host.length > 253) return true;
  if (host === 'localhost' || BLOCKED_HOST_SUFFIX_RE.test(host)) return true;
  // Block IPv6 literals ([::1], ::1, [fe80::...], [fc00::...], [::ffff:127.0.0.1])
  if (host.includes(':') || host.startsWith('[') || host.endsWith(']')) {
    return true;
  }
  // Block integer/hex IP encodings (e.g., 2130706433, 0x7f000001)
  if (PURE_INTEGER_HOST_RE.test(host)) return true;
  // Block private/loopback/link-local IPv4
  if (IPV4_DOTTED_RE.test(host)) {
    return isBlockedIpv4(host);
  }
  // Require at least one dot (public FQDN) and no empty labels
  if (!host.includes('.') || host.startsWith('.') || host.includes('..')) {
    return true;
  }
  const labels = host.split('.');
  if (labels.some((l) => l.length === 0 || l.length > 63)) return true;
  // Block numeric-only TLD or IPv4-like octal/hex dotted forms (e.g., 0x7f.0.0.1)
  const tld = labels[labels.length - 1] ?? '';
  if (/^\d+$/.test(tld) || /^0x/i.test(tld)) return true;
  return false;
}

function extractFallbackTitleFromUrl(parsed: URL, cleanHost: string): string {
  const segments = parsed.pathname
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean);

  // Prefer the longest descriptive segment (skip generic prefixes like "products", "dp", "p", "item")
  const genericSegments = new Set([
    'p',
    'dp',
    'gp',
    'product',
    'products',
    'item',
    'items',
    'shop',
    'store',
    'maps',
    'place',
    'vi',
    'en',
    'cs',
  ]);

  let candidate = '';
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    let decoded = segments[i]!;
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep raw segment if malformed percent encoding
    }
    const stripped = decoded
      .replace(LONE_SURROGATE_GLOBAL_RE, '')
      .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
      .replace(/-i\.\d+\.\d+$/i, '')
      .replace(/\.(?:html?|php|aspx?)$/i, '')
      .replace(/[-_+]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!stripped) continue;
    const lower = stripped.toLowerCase();
    if (genericSegments.has(lower) || /^\d+$/.test(stripped)) continue;
    if (stripped.length > candidate.length) {
      candidate = stripped;
    }
  }

  if (candidate.length >= 2) {
    const bounded = candidate.slice(0, MAX_REQUEST_TITLE_LENGTH).trim();
    if (bounded.length >= 2) {
      return bounded.charAt(0).toUpperCase() + bounded.slice(1);
    }
  }
  return cleanHost;
}

/**
 * Strictly validates an external http(s) URL for Review Requests,
 * rejecting non-http(s) schemes, credentials, control characters,
 * lone surrogates, and loopback/private/link-local SSRF targets.
 */
export function parseRequestSourceUrl(
  raw: unknown
): ParsedRequestSourceUrl | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_REQUEST_URL_LENGTH ||
    CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_REQUEST_URL_LENGTH) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (isBlockedHost(parsed.hostname)) {
    return null;
  }
  // Percent-encoding Unicode paths can expand `parsed.href` past the DB
  // `review_requests_source_url_format` check constraint (2048 chars).
  if (parsed.href.length > MAX_REQUEST_URL_LENGTH) {
    return null;
  }

  const cleanHost = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const suggestedTitle = extractFallbackTitleFromUrl(parsed, cleanHost);

  return {
    url: parsed.href,
    hostname: cleanHost,
    suggestedTitle,
  };
}

export function normalizeRequestSort(raw: unknown): ReviewRequestSort {
  if (typeof raw !== 'string') return 'hot';
  const cleaned = raw.trim().toLowerCase();
  if (
    cleaned === 'hot' ||
    cleaned === 'bounty' ||
    cleaned === 'newest' ||
    cleaned === 'answered'
  ) {
    return cleaned;
  }
  return 'hot';
}

export function sanitizeRequestInput(
  body: unknown
): SanitizeRequestInputResult {
  if (!isPlainRecord(body)) {
    return { ok: false, error: 'Request payload must be a JSON object.' };
  }

  const rawSourceUrl = ownProp(body, 'source_url');
  let parsedUrl: ParsedRequestSourceUrl | null = null;
  if (
    rawSourceUrl !== undefined &&
    rawSourceUrl !== null &&
    rawSourceUrl !== ''
  ) {
    if (typeof rawSourceUrl !== 'string') {
      return { ok: false, error: 'Invalid source URL.' };
    }
    parsedUrl = parseRequestSourceUrl(rawSourceUrl);
    if (!parsedUrl) {
      return {
        ok: false,
        error: 'Source URL must be a valid public http(s) link.',
      };
    }
  }

  const rawTitle = ownProp(body, 'requested_title');
  let title = '';
  if (rawTitle !== undefined && rawTitle !== null) {
    if (typeof rawTitle !== 'string') {
      return { ok: false, error: 'Requested title must be a string.' };
    }
    if (HAS_LONE_SURROGATE_RE.test(rawTitle)) {
      return {
        ok: false,
        error: 'Requested title contains invalid characters.',
      };
    }
    title = rawTitle
      .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  if (!title && parsedUrl) {
    title = parsedUrl.suggestedTitle;
  }

  if (title.length < MIN_REQUEST_TITLE_LENGTH) {
    return {
      ok: false,
      error: 'Please provide a product/place title or a valid link.',
    };
  }
  if (title.length > MAX_REQUEST_TITLE_LENGTH) {
    return {
      ok: false,
      error: `Title must be at most ${MAX_REQUEST_TITLE_LENGTH} characters.`,
    };
  }

  const rawNote = ownProp(body, 'question_note');
  let questionNote: string | null = null;
  if (rawNote !== undefined && rawNote !== null && rawNote !== '') {
    if (typeof rawNote !== 'string') {
      return { ok: false, error: 'Question note must be a string.' };
    }
    if (HAS_LONE_SURROGATE_RE.test(rawNote)) {
      return { ok: false, error: 'Question note contains invalid characters.' };
    }
    const cleanedNote = rawNote
      .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleanedNote.length > MAX_REQUEST_NOTE_LENGTH) {
      return {
        ok: false,
        error: `Question note must be at most ${MAX_REQUEST_NOTE_LENGTH} characters.`,
      };
    }
    questionNote = cleanedNote.length > 0 ? cleanedNote : null;
  }

  const rawBounty = ownProp(body, 'bounty_rate');
  let bountyRate = 0;
  if (rawBounty !== undefined && rawBounty !== null && rawBounty !== '') {
    const numeric =
      typeof rawBounty === 'number'
        ? rawBounty
        : typeof rawBounty === 'string' && /^\d+$/.test(rawBounty.trim())
          ? Number(rawBounty.trim())
          : Number.NaN;
    if (
      !Number.isFinite(numeric) ||
      !Number.isInteger(numeric) ||
      numeric < MIN_REQUEST_BOUNTY ||
      numeric > MAX_REQUEST_BOUNTY
    ) {
      return {
        ok: false,
        error: `Bounty must be a whole number between ${MIN_REQUEST_BOUNTY} and ${MAX_REQUEST_BOUNTY} RATE.`,
      };
    }
    bountyRate = numeric;
  }

  const rawItemId = ownProp(body, 'item_id');
  let itemId: string | null = null;
  if (rawItemId !== undefined && rawItemId !== null && rawItemId !== '') {
    if (!isValidUuid(rawItemId)) {
      return { ok: false, error: 'Invalid item_id format.' };
    }
    itemId = rawItemId.trim().toLowerCase();
  }

  const rawCategorySlug = ownProp(body, 'category_slug');
  let categorySlug: string | null = null;
  if (
    rawCategorySlug !== undefined &&
    rawCategorySlug !== null &&
    rawCategorySlug !== ''
  ) {
    if (typeof rawCategorySlug !== 'string') {
      return { ok: false, error: 'Invalid category_slug.' };
    }
    const cleanedSlug = rawCategorySlug
      .replace(CONTROL_CHAR_GLOBAL_RE, '')
      .trim()
      .toLowerCase();
    if (
      cleanedSlug.length > 0 &&
      cleanedSlug.length <= 64 &&
      CATEGORY_SLUG_RE.test(cleanedSlug)
    ) {
      categorySlug = cleanedSlug;
    }
  }

  return {
    ok: true,
    data: {
      requested_title: title,
      source_url: parsedUrl ? parsedUrl.url : null,
      source_hostname: parsedUrl ? parsedUrl.hostname : null,
      item_id: itemId,
      category_slug: categorySlug,
      question_note: questionNote,
      bounty_rate: bountyRate,
    },
  };
}

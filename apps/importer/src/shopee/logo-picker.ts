/**
 * Picks the official logo of an organization from its own website (DOS/Rate#3554).
 *
 * The logo is the one the site itself declares, in this order:
 *   1. `logo` of a JSON-LD node (schema.org Organization and its kin);
 *   2. `itemprop="logo"` in the markup;
 *   3. the site's own header logo image (`<img>` whose class, id, alt or file name says "logo");
 *   4. `og:image` / `twitter:image`, only when it is a logo: small (OG_MAX_SIDE) AND its file name
 *      says so, or it is close to square, because most sites put a banner there (a big picture
 *      named "seoLogo" is still a banner: DOS/Rate#3665);
 *   5. `apple-touch-icon`, the largest first;
 *   6. the largest declared icon / favicon (`sizes`),
 * A candidate is fetched and judged; the first one that passes wins. Third-party logo sites and
 * search-image results are never asked: only URLs the site's own page declares are candidates,
 * and the hosts of known logo aggregators are refused outright.
 *
 * Judging a picture: it must be an image the bytes say it is (PNG, JPEG, GIF, WebP, ICO or a
 * script-free SVG), at least MIN_SHORT_SIDE pixels on its short side (a vector has no size), not
 * more than MAX_ASPECT times longer than wide, and not a 1x1 pixel, a spacer or a placeholder.
 *
 * This file is pure: the page and the picture come in through `PickDeps`, so the order and the
 * rejections are tested without a network.
 */

export type LogoSource =
  | 'jsonld'
  | 'itemprop'
  | 'page-logo'
  | 'og-image'
  | 'apple-touch-icon'
  | 'icon'
  /** A logo URL a person picked by hand for an organization (PINNED_LOGOS in the job). */
  | 'pinned';

export interface LogoCandidate {
  readonly url: string;
  readonly source: LogoSource;
  /** The `sizes` hint of an icon (its larger side), or 0 when the page gives none. */
  readonly sizeHint: number;
}

/** A picture fetched for judging: its bytes and the type the server named. */
export interface FetchedImage {
  readonly url: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

export interface ImageInfo {
  readonly format: 'png' | 'jpeg' | 'gif' | 'webp' | 'ico' | 'svg';
  /** Pixels; null for a vector (SVG) that declares no size. */
  readonly width: number | null;
  readonly height: number | null;
}

export type LogoRejection =
  | 'not-an-image'
  | 'too-small'
  | 'tiny-file'
  | 'too-wide'
  | 'placeholder'
  | 'unsafe-svg'
  | 'not-a-logo'
  | 'aggregator'
  | 'insecure'
  | 'too-large'
  | 'fetch-failed';

export interface PickedLogo {
  readonly url: string;
  readonly source: LogoSource;
  readonly format: ImageInfo['format'];
  readonly width: number | null;
  readonly height: number | null;
  /** Whether the picture sits on the official site's own domain (false: a CDN the page declares). */
  readonly sameSite: boolean;
}

export interface LogoPickResult {
  readonly logo: PickedLogo | null;
  /** Why each candidate that was tried did not pass, in the order tried. */
  readonly rejected: ReadonlyArray<{
    readonly url: string;
    readonly source: LogoSource;
    readonly reason: LogoRejection;
  }>;
  /** How many candidates the page declared. */
  readonly candidates: number;
}

export interface PickDeps {
  readonly fetchImage: (url: string) => Promise<FetchedImage | null>;
  /** Words of the organization's name: an og:image has to carry one (or say "logo") to count. */
  readonly brandTokens?: readonly string[];
}

export const MIN_SHORT_SIDE = 96;
export const MAX_ASPECT = 5;
/** A raster file smaller than this is a pixel, a spacer or a stub, not a logo. */
export const MIN_RASTER_BYTES = 400;
export const MAX_CANDIDATES = 12;
/** An og:image longer than this on its long side is a share banner, not a logo (DOS/Rate#3665). */
export const OG_MAX_SIDE = 600;
/** A logo hotlinked at a 1.5 MB file is not a logo: the fetch reads this much and no more. */
export const MAX_LOGO_BYTES = 1_500_000;

/** Logo aggregators, favicon services and image search: never a source, even when a page links them. */
const AGGREGATOR_HOSTS: readonly string[] = [
  'logo.clearbit.com',
  'clearbit.com',
  'brandfetch.io',
  'brandfetch.com',
  'seeklogo.com',
  'seeklogo.net',
  'logowik.com',
  'logo.wine',
  'logos-world.net',
  'worldvectorlogo.com',
  'freepnglogos.com',
  'pngwing.com',
  'pngegg.com',
  'pngtree.com',
  'logodix.com',
  'logos.fandom.com',
  'wikimedia.org',
  'wikipedia.org',
  'google.com',
  'gstatic.com',
  'googleusercontent.com',
  'bing.com',
  'duckduckgo.com',
  'favicon.io',
  'favicon.im',
  'faviconkit.com',
  'icon.horse',
  'iconfinder.com',
  'flaticon.com',
  'pinimg.com',
  'pinterest.com',
  'facebook.com',
  'fbcdn.net',
  'twimg.com',
  'instagram.com',
  'cdninstagram.com',
  'linkedin.com',
  'licdn.com',
  'haitrieu.com',
  'inkythuatso.com',
  '1000logos.net',
  'vectorlogo.zone',
  'cdnlogo.com',
  'logo.dev',
  'imgur.com',
  'ibb.co',
  'imgbb.com',
  'postimg.cc',
  'flickr.com',
  'staticflickr.com',
  'unsplash.com',
  'pexels.com',
  'shutterstock.com',
  'istockphoto.com',
  'freepik.com',
  'vecteezy.com',
  'dreamstime.com',
  'alamy.com',
  'gettyimages.com',
  'cloudfront-logo.com',
];

const PLACEHOLDER_NAME =
  /(?:^|[/_.-])(?:placeholder|no[-_]?image|noimage|default[-_]?(?:image|img|logo|avatar)|blank|spacer|pixel|transparent|1x1|dummy|lazy[-_]?load|loading)(?:[/_.-]|$)/i;

const MAX_HTML_SCAN_CHARS = 400_000;
const MAX_SCRIPT_OPEN_TAG_CHARS = 600;
const MAX_JSONLD_BLOCK_CHARS = 100_000;
const MAX_JSONLD_DEPTH = 6;
const MAX_JSONLD_ARRAY_ITEMS = 50;
const MAX_JSONLD_LOGO_ARRAY_ITEMS = 5;
const MAX_JSONLD_URLS = 64;
const MAX_TAG_ATTRS = 64;
const MAX_SNIFF_BYTES = 5_000_000;
const MAX_PNG_DIMENSION = 0x7fffffff;
const MAX_BRAND_NAMES = 64;
const MAX_BRAND_NAME_CHARS = 2_048;
const MAX_BRAND_TOKENS = 64;
const MAX_BRAND_TEXT_CHARS = 4_096;
const MAX_BRAND_TOKEN_CHARS = 128;

const CONTROL_CHAR_RE = /\p{Cc}/u;
// Illegal XML 1.0 control characters (NUL, C0 except TAB/LF/CR, DEL, C1).
// eslint-disable-next-line no-control-regex
const SVG_ILLEGAL_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;

const VALID_LOGO_SOURCES: ReadonlySet<LogoSource> = new Set([
  'jsonld',
  'itemprop',
  'page-logo',
  'og-image',
  'apple-touch-icon',
  'icon',
  'pinned',
]);

const GENERIC_SECOND_LEVEL_LABELS: ReadonlySet<string> = new Set([
  'com',
  'net',
  'org',
  'edu',
  'gov',
  'co',
  'ac',
  'biz',
  'info',
]);

const BRAND_STOP_WORDS: ReadonlySet<string> = new Set([
  'viet',
  'nam',
  'group',
  'bank',
  'holdings',
  'land',
  'construction',
  'services',
  'service',
  'telecom',
  'homes',
  'home',
  'property',
  'management',
  'company',
  'cong',
  'ty',
  'tap',
  'doan',
  'the',
  'and',
  'xay',
  'dung',
  'invest',
  'cloud',
  'hosting',
  'standard',
]);

function hasLoneSurrogate(value: string): boolean {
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

function hasControlOrLoneSurrogate(value: string): boolean {
  return CONTROL_CHAR_RE.test(value) || hasLoneSurrogate(value);
}

/** Slices `value` to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
function safeSlice(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 0) return '';
  let end = maxChars;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    const next = value.charCodeAt(end);
    if (next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

function isSafeArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value) as unknown;
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  return /^(?:https?:)?\/\/[^/?#]*@/i.test(rawUrl);
}

function hasEmptyAuthorityHost(rawUrl: string): boolean {
  return /^(?:https?:)?\/\/(?:[/?#:]|$)/i.test(rawUrl);
}

function normalizeHostname(hostname: unknown): string | null {
  if (typeof hostname !== 'string' || hasControlOrLoneSurrogate(hostname)) return null;
  const trimmed = hostname.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const host = trimmed.toLowerCase().replace(/\.+$/, '');
  if (!host || host.startsWith('.') || host.includes('..')) return null;
  return host;
}

function parseSafeHttpsUrl(raw: unknown): { readonly url: string; readonly host: string } | null {
  if (typeof raw !== 'string') return null;
  if (
    !raw ||
    raw !== raw.trim() ||
    /\s/.test(raw) ||
    !raw.startsWith('https://') ||
    hasControlOrLoneSurrogate(raw) ||
    hasAuthorityAtSign(raw) ||
    hasEmptyAuthorityHost(raw)
  ) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    const host = normalizeHostname(parsed.hostname);
    if (!host) return null;
    return { url: raw, host };
  } catch {
    return null;
  }
}

/** Last label, or last two when the second-level label is generic ("com.vn"), so "www.acb.com.vn" is "acb.com.vn". */
export function registrableHost(hostname: string): string {
  const host = normalizeHostname(hostname);
  if (!host) return '';
  const labels = host.split('.');
  if (labels.length <= 2) return labels.join('.');
  const tail2 = labels.slice(-2);
  if (tail2[1]!.length === 2 && GENERIC_SECOND_LEVEL_LABELS.has(tail2[0]!)) {
    return labels.slice(-3).join('.');
  }
  return tail2.join('.');
}

export function isAggregatorHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  return AGGREGATOR_HOSTS.some(a => host === a || host.endsWith(`.${a}`));
}

function codePoint(n: number): string {
  if (!Number.isInteger(n)) return '';
  if (n < 0x20 || n > 0x10ffff) return '';
  if (n >= 0x7f && n <= 0x9f) return '';
  if (n >= 0xd800 && n <= 0xdfff) return '';
  return String.fromCodePoint(n);
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    amp: '&',
    quot: '"',
    apos: "'",
    lt: '<',
    gt: '>',
  })
);

/** One pass, so "&amp;lt;" becomes "&lt;" and no further (no double unescaping). */
function decodeEntities(value: string): string {
  return value
    .replace(
      /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,16}));/gi,
      (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
        if (hex !== undefined) return codePoint(parseInt(hex, 16));
        if (dec !== undefined) return codePoint(parseInt(dec, 10));
        const lower = (name ?? '').toLowerCase();
        return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower]! : whole;
      }
    )
    .trim();
}

/** The attributes of one tag, lower-cased names, entity-decoded values. */
function parseAttrs(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m: RegExpExecArray | null;
  // Skip the tag name itself.
  const body = tag.replace(/^<\s*[a-zA-Z0-9-]+/, '');
  let count = 0;
  while ((m = re.exec(body)) !== null && count < MAX_TAG_ATTRS) {
    count += 1;
    const name = m[1]!.toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ''));
  }
  return attrs;
}

function resolveHttpUrl(raw: string | undefined, base: string): string | null {
  if (typeof raw !== 'string' || typeof base !== 'string') return null;
  const value = raw.trim();
  if (
    !value ||
    hasControlOrLoneSurrogate(value) ||
    hasControlOrLoneSurrogate(base) ||
    hasAuthorityAtSign(value) ||
    hasAuthorityAtSign(base) ||
    hasEmptyAuthorityHost(value) ||
    /^(?:data|javascript|vbscript|blob|about|mailto|tel):/i.test(value)
  ) {
    return null;
  }
  try {
    const u = new URL(value, base);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    if (!normalizeHostname(u.hostname)) return null;
    // rate.vn is served over https: a plain-http picture would be blocked as mixed content.
    u.protocol = 'https:';
    u.hash = '';
    const serialized = u.toString();
    return hasControlOrLoneSurrogate(serialized) ? null : serialized;
  } catch {
    return null;
  }
}

function sizeHintOf(sizes: string | undefined): number {
  if (!sizes) return 0;
  let best = 0;
  for (const part of sizes.split(/\s+/)) {
    const m = /^(\d{1,4})x(\d{1,4})$/i.exec(part);
    if (m) best = Math.max(best, Number(m[1]), Number(m[2]));
  }
  return best;
}

function logoFromJsonLd(node: unknown, out: string[], depth = 0): void {
  if (
    depth > MAX_JSONLD_DEPTH ||
    out.length >= MAX_JSONLD_URLS ||
    node === null ||
    node === undefined
  ) {
    return;
  }
  if (isSafeArray(node)) {
    const limit = Math.min(node.length, MAX_JSONLD_ARRAY_ITEMS);
    for (let i = 0; i < limit && out.length < MAX_JSONLD_URLS; i += 1) {
      if (!Object.hasOwn(node, i)) continue;
      logoFromJsonLd(node[i], out, depth + 1);
    }
    return;
  }
  if (!isPlainRecord(node)) return;

  const pushUrl = (v: unknown, nestedDepth: number): void => {
    if (out.length >= MAX_JSONLD_URLS || nestedDepth > MAX_JSONLD_DEPTH) return;
    if (typeof v === 'string') {
      out.push(v);
    } else if (isPlainRecord(v)) {
      for (const key of ['url', 'contentUrl', '@id']) {
        if (Object.hasOwn(v, key) && typeof v[key] === 'string') {
          out.push(v[key]);
          return;
        }
      }
    } else if (isSafeArray(v)) {
      const limit = Math.min(v.length, MAX_JSONLD_LOGO_ARRAY_ITEMS);
      for (let i = 0; i < limit && out.length < MAX_JSONLD_URLS; i += 1) {
        if (!Object.hasOwn(v, i)) continue;
        pushUrl(v[i], nestedDepth + 1);
      }
    }
  };

  if (Object.hasOwn(node, 'logo') && node.logo !== undefined) {
    pushUrl(node.logo, depth + 1);
  }
  for (const key of ['@graph', 'publisher', 'provider', 'brand', 'parentOrganization']) {
    if (out.length >= MAX_JSONLD_URLS) break;
    if (Object.hasOwn(node, key) && node[key] !== undefined) {
      logoFromJsonLd(node[key], out, depth + 1);
    }
  }
}

/** A partner's, a payment scheme's, a sub-brand's, an award's or a light-on-dark variant's logo is not the site's own. */
const NOT_OWN_LOGO =
  /partner|client|customer|sponsor|footer|payment|bank[-_ ]?list|brand[-_ ]?list|award|badge|certif|iso[-_ ]?\d|top[-_ ]?\d+|vnpay|momo|zalopay|napas|visa|master[-_ ]?card|jcb|chatbot|(?:^|[^a-z])ai(?:[^a-z]|$)|(?:^|[^a-z])app(?:[^a-z]|$)|myvib|white|trang(?![a-z])|trắng|inverse|negative|reverse|dark[-_ ]?mode|pci|dss|compliant|soc2|gdpr|chung[-_ ]?chi|giai[-_ ]?thuong|sao[-_ ]?vang|danh[-_ ]?hieu|item|slide|carousel|bhtg/i;

function foldAlnum(value: string, maxChars: number): string {
  return safeSlice(value, maxChars)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

/** The words of an organization's name that a logo file or alt text would carry ("techcombank", "vpbank"). */
export function brandTokensOf(...names: string[]): string[] {
  const out = new Set<string>();
  const limit = Math.min(names.length, MAX_BRAND_NAMES);
  for (let i = 0; i < limit && out.size < MAX_BRAND_TOKENS; i += 1) {
    const name = names[i];
    if (typeof name !== 'string' || !name) continue;
    const folded = foldAlnum(name, MAX_BRAND_NAME_CHARS);
    const compactWhole = folded.replace(/[^a-z0-9]+/g, '');
    if (compactWhole.length >= 3 && compactWhole.length <= 24) out.add(compactWhole);
    for (const word of folded.split(/[^a-z0-9]+/)) {
      if (out.size >= MAX_BRAND_TOKENS) break;
      if (word.length >= 3 && !BRAND_STOP_WORDS.has(word)) out.add(word);
    }
  }
  return [...out];
}

function snapshotBrandTokens(tokens: unknown): readonly string[] {
  if (!isSafeArray(tokens)) return [];
  const out: string[] = [];
  const limit = Math.min(tokens.length, MAX_BRAND_TOKENS);
  for (let i = 0; i < limit; i += 1) {
    if (!Object.hasOwn(tokens, i)) continue;
    let raw: unknown;
    try {
      raw = tokens[i];
    } catch {
      continue;
    }
    if (typeof raw !== 'string' || hasControlOrLoneSurrogate(raw)) continue;
    const folded = foldAlnum(raw, MAX_BRAND_TOKEN_CHARS).replace(/[^a-z0-9]+/g, '');
    if (folded.length > 0) out.push(folded);
  }
  return out;
}

export function hitsBrand(text: string, tokens: readonly string[]): boolean {
  if (typeof text !== 'string' || !isSafeArray(tokens) || tokens.length === 0) return false;
  const compact = foldAlnum(text, MAX_BRAND_TEXT_CHARS).replace(/[^a-z0-9]+/g, '');
  if (!compact) return false;
  const safeTokens = snapshotBrandTokens(tokens);
  if (safeTokens.length === 0) return false;
  return safeTokens.some(t => compact.includes(t));
}

/** Whether the tag at `index` sits inside a link to the site's home page (how a header logo is built). */
function insideHomeLink(html: string, index: number, pageUrl: string): boolean {
  const before = html.slice(Math.max(0, index - 400), index);
  const open = before.lastIndexOf('<a');
  if (open < 0 || before.indexOf('</a', open) >= 0) return false;
  const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(before.slice(open));
  const raw = href?.[1] ?? href?.[2];
  if (raw === undefined) return false;
  const decoded = decodeEntities(raw);
  if (
    hasControlOrLoneSurrogate(decoded) ||
    hasAuthorityAtSign(decoded) ||
    /^\s*(?:#|javascript:|vbscript:|data:)/i.test(decoded)
  ) {
    return false;
  }
  try {
    const u = new URL(decoded, pageUrl);
    const base = new URL(pageUrl);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) {
      return false;
    }
    return u.hostname === base.hostname && (u.pathname === '/' || u.pathname === '') && !u.search;
  } catch {
    return false;
  }
}

/**
 * The logo candidates a page declares, in the order of the file header. `pageUrl` is the final URL
 * the page was fetched from (relative references resolve against it).
 */
export function extractLogoCandidates(
  html: string,
  pageUrl: string,
  brandTokens: readonly string[] = []
): LogoCandidate[] {
  if (
    typeof html !== 'string' ||
    typeof pageUrl !== 'string' ||
    hasControlOrLoneSurrogate(pageUrl) ||
    hasAuthorityAtSign(pageUrl) ||
    hasEmptyAuthorityHost(pageUrl)
  ) {
    return [];
  }
  try {
    const parsedPage = new URL(pageUrl);
    if (
      (parsedPage.protocol !== 'https:' && parsedPage.protocol !== 'http:') ||
      parsedPage.username ||
      parsedPage.password ||
      !normalizeHostname(parsedPage.hostname)
    ) {
      return [];
    }
  } catch {
    return [];
  }
  const safeBrandTokens = snapshotBrandTokens(brandTokens);
  const out: LogoCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined, source: LogoSource, sizeHint = 0): void => {
    const url = resolveHttpUrl(raw, pageUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push({ url, source, sizeHint });
  };
  const head = safeSlice(html, MAX_HTML_SCAN_CHARS);

  // 1. JSON-LD
  // Found with plain scans (no regex that reads to the end of the page from every "<script").
  const scriptOpen = /<script\b/gi;
  const scriptClose = /<\/script\b/gi;
  let so: RegExpExecArray | null;
  let ldCount = 0;
  while ((so = scriptOpen.exec(head)) !== null && ldCount < 20) {
    const tagEnd = head.indexOf('>', so.index);
    if (tagEnd < 0) break;
    const openTag = safeSlice(
      head.slice(so.index, Math.min(tagEnd + 1, so.index + MAX_SCRIPT_OPEN_TAG_CHARS + 1)),
      MAX_SCRIPT_OPEN_TAG_CHARS
    );
    scriptOpen.lastIndex = tagEnd + 1;
    if (!/\btype\s*=\s*["']?application\/ld\+json/i.test(openTag)) continue;
    scriptClose.lastIndex = tagEnd + 1;
    const close = scriptClose.exec(head);
    if (!close) break;
    ldCount += 1;
    scriptOpen.lastIndex = close.index;
    const blockLen = close.index - (tagEnd + 1);
    if (blockLen <= 0 || blockLen > MAX_JSONLD_BLOCK_CHARS) continue;
    const rawJson = head.slice(tagEnd + 1, close.index).trim();
    if (!rawJson) continue;
    try {
      const urls: string[] = [];
      logoFromJsonLd(JSON.parse(rawJson), urls);
      for (const u of urls) add(u, 'jsonld');
    } catch {
      // A broken block is skipped; the other sources still apply.
    }
  }

  const metas: Array<{ tag: string; attrs: Map<string, string>; index: number }> = [];
  const tagRe = /<(?:link|meta|img)\b[^>]{0,3000}>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(head)) !== null && metas.length < 4000) {
    metas.push({ tag: tm[0], attrs: parseAttrs(tm[0]), index: tm.index });
  }

  // 2. itemprop="logo"
  for (const { attrs } of metas) {
    if ((attrs.get('itemprop') ?? '').toLowerCase() === 'logo') {
      add(attrs.get('src') ?? attrs.get('content') ?? attrs.get('href'), 'itemprop');
    }
  }

  // 3. The header logo image: an <img> that calls itself a logo and is not a partner's, an app's or
  // a payment scheme's. The ones in a link to the home page, and the ones that carry the
  // organization's name, come first.
  const pageLogos: Array<{ src: string; score: number }> = [];
  for (const { tag, attrs, index } of metas) {
    if (!/^<\s*img/i.test(tag)) continue;
    const src = attrs.get('data-src') ?? attrs.get('src');
    const label = `${attrs.get('class') ?? ''} ${attrs.get('id') ?? ''} ${attrs.get('alt') ?? ''}`;
    const file = (src ?? '').split(/[?#]/)[0]!.split('/').pop() ?? '';
    const says = /(?:^|[^a-z])logo(?:[^a-z]|$)/i;
    if (!(says.test(label) || says.test(file))) continue;
    if (NOT_OWN_LOGO.test(`${label} ${file}`)) continue;
    const home = insideHomeLink(head, index, pageUrl);
    const brand = hitsBrand(`${label} ${file}`, safeBrandTokens);
    // A logo that is neither in the home link nor carries the name is somebody else's (a footer
    // partner, a regulator's seal).
    if (!home && !brand) continue;
    pageLogos.push({ src: src ?? '', score: (home ? 2 : 0) + (brand ? 1 : 0) });
  }
  pageLogos.sort((a, b) => b.score - a.score);
  for (const p of pageLogos.slice(0, 2)) add(p.src, 'page-logo');

  // 4. og:image / twitter:image (judged for being a logo later)
  for (const { attrs } of metas) {
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
    if (key === 'og:image' || key === 'og:image:url' || key === 'og:image:secure_url') {
      add(attrs.get('content'), 'og-image');
    } else if (key === 'twitter:image' || key === 'twitter:image:src') {
      add(attrs.get('content'), 'og-image');
    }
  }

  // 5 and 6. apple-touch-icon, then the other icons, the largest first.
  const icons: Array<{ url: string; source: LogoSource; hint: number }> = [];
  for (const { tag, attrs } of metas) {
    if (!/^<\s*link/i.test(tag)) continue;
    const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    const url = resolveHttpUrl(attrs.get('href'), pageUrl);
    if (!url) continue;
    const hint = sizeHintOf(attrs.get('sizes'));
    if (rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed')) {
      icons.push({ url, source: 'apple-touch-icon', hint });
    } else if (rel.includes('icon') || rel.includes('shortcut') || rel.includes('mask-icon')) {
      icons.push({ url, source: 'icon', hint });
    } else if (rel.includes('logo')) {
      add(attrs.get('href'), 'itemprop');
    }
  }
  const rank = (s: LogoSource): number => (s === 'apple-touch-icon' ? 0 : 1);
  icons.sort((a, b) => rank(a.source) - rank(b.source) || b.hint - a.hint);
  for (const i of icons) add(i.url, i.source, i.hint);

  return out.slice(0, MAX_CANDIDATES);
}

/* ------------------------------------------------------------------------------------------ */
/* Picture bytes                                                                              */
/* ------------------------------------------------------------------------------------------ */

function u32be(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
}
function u16le(b: Uint8Array, o: number): number {
  return b[o]! | (b[o + 1]! << 8);
}
function ascii(b: Uint8Array, o: number, n: number): string {
  let s = '';
  for (let i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]!);
  return s;
}

function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  let o = 2;
  while (o + 9 <= b.length) {
    if (b[o] !== 0xff) {
      o += 1;
      continue;
    }
    const marker = b[o + 1]!;
    if (marker === 0xff) {
      o += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2;
      continue;
    }
    const len = (b[o + 2]! << 8) | b[o + 3]!;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const height = (b[o + 5]! << 8) | b[o + 6]!;
      const width = (b[o + 7]! << 8) | b[o + 8]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (len < 2) return null;
    o += 2 + len;
  }
  return null;
}

function webpSize(b: Uint8Array): { width: number; height: number } | null {
  const kind = ascii(b, 12, 4);
  if (kind === 'VP8 ' && b.length >= 30) {
    const width = u16le(b, 26) & 0x3fff;
    const height = u16le(b, 28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (kind === 'VP8L' && b.length >= 25) {
    const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (kind === 'VP8X' && b.length >= 30) {
    const w = (b[24]! | (b[25]! << 8) | (b[26]! << 16)) + 1;
    const h = (b[27]! | (b[28]! << 8) | (b[29]! << 16)) + 1;
    return { width: w, height: h };
  }
  return null;
}

function icoSize(b: Uint8Array): { width: number; height: number } | null {
  const count = u16le(b, 4);
  let best: { width: number; height: number } | null = null;
  for (let i = 0; i < Math.min(count, 32); i++) {
    const o = 6 + i * 16;
    if (o + 16 > b.length) break;
    const w = b[o]! === 0 ? 256 : b[o]!;
    const h = b[o + 1]! === 0 ? 256 : b[o + 1]!;
    if (!best || w * h > best.width * best.height) best = { width: w, height: h };
  }
  return best;
}

function isXmlWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/** Whether the text is an SVG: an optional XML declaration, comments and doctype, then "<svg". No backtracking. */
function startsWithSvg(text: string): boolean {
  let i = text.startsWith('\uFEFF') ? 1 : 0;
  const n = text.length;
  for (let steps = 0; steps < 64; steps += 1) {
    while (i < n && isXmlWhitespace(text.charCodeAt(i))) i += 1;
    if (text.startsWith('<?', i)) {
      const e = text.indexOf('?>', i + 2);
      if (e < 0) return false;
      i = e + 2;
    } else if (text.startsWith('<!--', i)) {
      const e = text.indexOf('-->', i + 4);
      if (e < 0) return false;
      i = e + 3;
    } else if (text.slice(i, i + 9).toLowerCase() === '<!doctype') {
      const closeAngle = text.indexOf('>', i + 9);
      if (closeAngle < 0) return false;
      const openBracket = text.indexOf('[', i + 9);
      if (openBracket >= 0 && openBracket < closeAngle) {
        const closeSubset = text.indexOf(']>', openBracket + 1);
        if (closeSubset < 0) return false;
        i = closeSubset + 2;
      } else {
        i = closeAngle + 1;
      }
    } else {
      break;
    }
  }
  return /^<svg[\s>]/i.test(text.slice(i, i + 6));
}

const UNSAFE_SVG_TAG_RE =
  /<(?:[\w-]+:)?(?:script|foreignObject|iframe|embed|object|animate(?:Transform|Motion|Color)?|set)[\s>/]/i;
const UNSAFE_SVG_EVENT_RE = /[\s/]on[a-z]+\s*=/i;
const UNSAFE_SVG_SCHEME_RE =
  /(?:^|[^a-z0-9_-])(?:j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t|v\s*b\s*s\s*c\s*r\s*i\s*p\s*t|d\s*a\s*t\s*a)\s*:/i;
const UNSAFE_SVG_ENTITY_RE = /<!\s*entity\b/i;

function isUnsafeSvgText(text: string): boolean {
  return (
    SVG_ILLEGAL_CONTROL_RE.test(text) ||
    hasLoneSurrogate(text) ||
    UNSAFE_SVG_TAG_RE.test(text) ||
    UNSAFE_SVG_EVENT_RE.test(text) ||
    UNSAFE_SVG_SCHEME_RE.test(text) ||
    UNSAFE_SVG_ENTITY_RE.test(text)
  );
}

function svgInfo(rawText: string): ImageInfo | 'unsafe' | null {
  if (SVG_ILLEGAL_CONTROL_RE.test(rawText) || hasLoneSurrogate(rawText)) {
    return 'unsafe';
  }
  const text = decodeEntities(rawText);
  const start = text.search(/<svg[\s>]/i);
  if (start < 0) return null;
  if (isUnsafeSvgText(rawText) || isUnsafeSvgText(text)) {
    return 'unsafe';
  }
  const tag = /<svg\b[^>]{0,4000}>/i.exec(text.slice(start))?.[0];
  if (!tag) return null;
  const attrs = parseAttrs(tag);
  const num = (v: string | undefined): number | null => {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(v ?? '');
    return m ? Math.round(Number(m[1])) : null;
  };
  let width = num(attrs.get('width'));
  let height = num(attrs.get('height'));
  if (width === null || height === null) {
    const vb = (attrs.get('viewbox') ?? '')
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (vb.length === 4 && vb.every(n => Number.isFinite(n)) && vb[2]! > 0 && vb[3]! > 0) {
      width = Math.round(vb[2]!);
      height = Math.round(vb[3]!);
    } else {
      width = null;
      height = null;
    }
  }
  return { format: 'svg', width, height };
}

function hasPngMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

/** What the bytes are, or null when they are not a picture format we accept. */
export function sniffImage(bytes: Uint8Array): ImageInfo | 'unsafe-svg' | null {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_SNIFF_BYTES) {
    return null;
  }
  if (hasPngMagic(bytes)) {
    const width = u32be(bytes, 16);
    const height = u32be(bytes, 20);
    if (width === 0 || height === 0 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
      return null;
    }
    return { format: 'png', width, height };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const size = jpegSize(bytes);
    return size ? { format: 'jpeg', ...size } : null;
  }
  if (bytes.length >= 10) {
    const gifHeader = ascii(bytes, 0, 6);
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
      const width = u16le(bytes, 6);
      const height = u16le(bytes, 8);
      return width > 0 && height > 0 ? { format: 'gif', width, height } : null;
    }
  }
  if (bytes.length >= 16 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    const size = webpSize(bytes);
    return size ? { format: 'webp', ...size } : null;
  }
  if (bytes.length >= 22 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) {
    const size = icoSize(bytes);
    return size ? { format: 'ico', ...size } : null;
  }
  const hasUtf8Bom =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const svgBytes = hasUtf8Bom ? bytes.subarray(3) : bytes;
  const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(svgBytes);
  if (startsWithSvg(text)) {
    // The whole file is checked, both raw (for illegal control bytes) and entity-decoded.
    const info = svgInfo(text);
    return info === 'unsafe' ? 'unsafe-svg' : info;
  }
  return null;
}

function snapshotFetchedImage(raw: unknown): FetchedImage | null {
  if (!isPlainRecord(raw)) return null;
  try {
    const url = raw.url;
    const contentType = raw.contentType;
    const bytes = raw.bytes;
    return {
      url: url as string,
      contentType: typeof contentType === 'string' ? contentType : '',
      bytes: bytes as Uint8Array,
    };
  } catch {
    return null;
  }
}

/** Whether a picture passes, or why not. `source` decides whether an og:image has to prove it is a logo. */
export function judgeLogo(
  image: FetchedImage,
  source: LogoSource,
  brandTokens: readonly string[] = []
): { ok: true; info: ImageInfo } | { ok: false; reason: LogoRejection } {
  const snap = snapshotFetchedImage(image);
  if (!snap) return { ok: false, reason: 'not-an-image' };
  if (typeof snap.url !== 'string' || hasControlOrLoneSurrogate(snap.url)) {
    return { ok: false, reason: 'insecure' };
  }
  if (!(snap.bytes instanceof Uint8Array)) return { ok: false, reason: 'not-an-image' };
  if (typeof source !== 'string' || !VALID_LOGO_SOURCES.has(source)) {
    return { ok: false, reason: 'not-a-logo' };
  }
  if (snap.bytes.length >= MAX_LOGO_BYTES) return { ok: false, reason: 'too-large' };
  const info = sniffImage(snap.bytes);
  if (info === 'unsafe-svg') return { ok: false, reason: 'unsafe-svg' };
  if (!info) return { ok: false, reason: 'not-an-image' };
  if (PLACEHOLDER_NAME.test(snap.url.split(/[?#]/)[0]!.split('/').slice(-2).join('/'))) {
    return { ok: false, reason: 'placeholder' };
  }
  if (info.format !== 'svg' && snap.bytes.length < MIN_RASTER_BYTES) {
    return { ok: false, reason: 'tiny-file' };
  }
  const safeBrandTokens = snapshotBrandTokens(brandTokens);
  if (info.width !== null && info.height !== null) {
    if (
      !Number.isFinite(info.width) ||
      !Number.isFinite(info.height) ||
      info.width <= 1 ||
      info.height <= 1
    ) {
      return { ok: false, reason: 'placeholder' };
    }
    const short = Math.min(info.width, info.height);
    const long = Math.max(info.width, info.height);
    // A pinned logo was looked at by a person: its size is theirs to judge (an SVG's declared size
    // is only its viewBox, not a resolution).
    if (short < MIN_SHORT_SIDE && source !== 'pinned') return { ok: false, reason: 'too-small' };
    if (long / short > MAX_ASPECT) return { ok: false, reason: 'too-wide' };
    if (source === 'og-image') {
      const name = snap.url.split(/[?#]/)[0]!.split('/').pop() ?? '';
      // A share picture is big; a logo placed there is small. A big og:image is a banner whatever
      // its file name says ("seoLogo.png" of HDBank is 835x835 with a campaign on it): DOS/Rate#3665.
      if (long > OG_MAX_SIDE) return { ok: false, reason: 'not-a-logo' };
      const namesLogo = /logo|brand|biểu|bieu|thuong-?hieu/i.test(name);
      // A banner or a stock share picture is no logo. An og:image counts only when its file name
      // says "logo", or carries the organization's name and the picture is near square.
      const namesBrand = hitsBrand(name, safeBrandTokens) && long / short <= 1.5;
      if (!namesLogo && !namesBrand) return { ok: false, reason: 'not-a-logo' };
      // 1200x630 and its kin is the share-card size: a logo placed on a banner is no logo.
      const ratio = long / short;
      if (info.width > info.height && ratio >= 1.85 && ratio <= 1.95) {
        return { ok: false, reason: 'not-a-logo' };
      }
    }
  } else if (source === 'og-image') {
    const name = snap.url.split(/[?#]/)[0]!.split('/').pop() ?? '';
    if (!/logo|brand/i.test(name) && !hitsBrand(name, safeBrandTokens)) {
      return { ok: false, reason: 'not-a-logo' };
    }
  }
  return { ok: true, info };
}

/**
 * The first candidate, in order, whose picture passes. `siteUrl` is the official site: it only
 * tells whether the winning picture sits on the site's own domain.
 */
export async function pickLogo(
  candidates: readonly LogoCandidate[],
  siteUrl: string,
  deps: PickDeps
): Promise<LogoPickResult> {
  if (!isSafeArray(candidates) || !isPlainRecord(deps)) {
    return { logo: null, rejected: [], candidates: 0 };
  }
  let fetchImage: PickDeps['fetchImage'];
  let brandTokens: readonly string[];
  try {
    const rawFetch = deps.fetchImage;
    if (typeof rawFetch !== 'function') {
      return { logo: null, rejected: [], candidates: 0 };
    }
    fetchImage = rawFetch;
    brandTokens = snapshotBrandTokens(deps.brandTokens);
  } catch {
    return { logo: null, rejected: [], candidates: 0 };
  }

  const safeCandidates: Array<{ readonly url: string; readonly source: LogoSource }> = [];
  const limit = Math.min(candidates.length, MAX_CANDIDATES);
  for (let i = 0; i < limit; i += 1) {
    if (!Object.hasOwn(candidates, i)) continue;
    let rawCandidate: unknown;
    try {
      rawCandidate = candidates[i];
    } catch {
      continue;
    }
    if (!isPlainRecord(rawCandidate)) continue;
    let url: unknown;
    let source: unknown;
    try {
      url = rawCandidate.url;
      source = rawCandidate.source;
    } catch {
      continue;
    }
    if (
      typeof url !== 'string' ||
      typeof source !== 'string' ||
      !VALID_LOGO_SOURCES.has(source as LogoSource)
    ) {
      continue;
    }
    safeCandidates.push({ url, source: source as LogoSource });
  }

  const rejected: Array<{ url: string; source: LogoSource; reason: LogoRejection }> = [];
  let siteHost = '';
  if (
    typeof siteUrl === 'string' &&
    !hasControlOrLoneSurrogate(siteUrl) &&
    !hasAuthorityAtSign(siteUrl) &&
    !hasEmptyAuthorityHost(siteUrl)
  ) {
    try {
      const parsedSite = new URL(siteUrl);
      if (
        (parsedSite.protocol === 'https:' || parsedSite.protocol === 'http:') &&
        parsedSite.username === '' &&
        parsedSite.password === ''
      ) {
        siteHost = registrableHost(parsedSite.hostname);
      }
    } catch {
      siteHost = '';
    }
  }

  for (const c of safeCandidates) {
    const parsedCandidate = parseSafeHttpsUrl(c.url);
    if (!parsedCandidate) {
      rejected.push({ url: c.url, source: c.source, reason: 'insecure' });
      continue;
    }
    if (isAggregatorHost(parsedCandidate.host)) {
      rejected.push({ url: c.url, source: c.source, reason: 'aggregator' });
      continue;
    }
    let rawImage: FetchedImage | null;
    try {
      rawImage = await fetchImage(c.url);
    } catch {
      rejected.push({ url: c.url, source: c.source, reason: 'fetch-failed' });
      continue;
    }
    if (!rawImage) {
      rejected.push({ url: c.url, source: c.source, reason: 'fetch-failed' });
      continue;
    }
    const image = snapshotFetchedImage(rawImage);
    if (!image) {
      rejected.push({ url: c.url, source: c.source, reason: 'not-an-image' });
      continue;
    }
    // Fail closed if the redirected final URL is unparseable, non-https, credentialed, or malformed.
    const parsedFinal = parseSafeHttpsUrl(image.url);
    if (!parsedFinal) {
      rejected.push({ url: c.url, source: c.source, reason: 'insecure' });
      continue;
    }
    // A redirect can end on an aggregator: the final URL counts too.
    if (isAggregatorHost(parsedFinal.host)) {
      rejected.push({ url: c.url, source: c.source, reason: 'aggregator' });
      continue;
    }
    const verdict = judgeLogo(image, c.source, brandTokens);
    if (!verdict.ok) {
      rejected.push({ url: c.url, source: c.source, reason: verdict.reason });
      continue;
    }
    return {
      logo: {
        url: parsedFinal.url,
        source: c.source,
        format: verdict.info.format,
        width: verdict.info.width,
        height: verdict.info.height,
        sameSite: siteHost !== '' && registrableHost(parsedFinal.host) === siteHost,
      },
      rejected,
      candidates: safeCandidates.length,
    };
  }
  return { logo: null, rejected, candidates: safeCandidates.length };
}

/**
 * A logo URL that a person picked by hand: it still has to be https, a safe image of an accepted
 * format, not an aggregator's, and not a placeholder (the same judging as any candidate, except
 * that its size is not refused). `siteUrl` only tells whether it sits on the organization's own domain.
 */
export function pickPinnedLogo(
  url: string,
  siteUrl: string,
  deps: PickDeps
): Promise<LogoPickResult> {
  return pickLogo([{ url, source: 'pinned', sizeHint: 0 }], siteUrl, deps);
}

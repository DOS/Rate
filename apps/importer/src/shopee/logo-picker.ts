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

/** Last label, or last two when the second-level label is generic ("com.vn"), so "www.acb.com.vn" is "acb.com.vn". */
export function registrableHost(hostname: string): string {
  const labels = hostname.toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const generic = new Set(['com', 'net', 'org', 'edu', 'gov', 'co', 'ac', 'biz', 'info']);
  const tail2 = labels.slice(-2);
  if (tail2[1]!.length === 2 && generic.has(tail2[0]!)) return labels.slice(-3).join('.');
  return tail2.join('.');
}

export function isAggregatorHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return AGGREGATOR_HOSTS.some(a => host === a || host.endsWith(`.${a}`));
}

function codePoint(n: number): string {
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
};

/** One pass, so "&amp;lt;" becomes "&lt;" and no further (no double unescaping). */
function decodeEntities(value: string): string {
  return value
    .replace(
      /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,5}));/gi,
      (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
        if (hex !== undefined) return codePoint(parseInt(hex, 16));
        if (dec !== undefined) return codePoint(parseInt(dec, 10));
        return NAMED_ENTITIES[(name ?? '').toLowerCase()] ?? whole;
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
  while ((m = re.exec(body)) !== null) {
    const name = m[1]!.toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ''));
  }
  return attrs;
}

function resolveHttpUrl(raw: string | undefined, base: string): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value || /^(?:data|javascript|blob|about|mailto|tel):/i.test(value)) return null;
  try {
    const u = new URL(value, base);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    // rate.vn is served over https: a plain-http picture would be blocked as mixed content.
    u.protocol = 'https:';
    u.hash = '';
    return u.toString();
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
  if (depth > 6 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 50)) logoFromJsonLd(item, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  const rec = node as Record<string, unknown>;
  const logo = rec.logo;
  const pushUrl = (v: unknown): void => {
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      for (const key of ['url', 'contentUrl', '@id']) {
        if (typeof o[key] === 'string') {
          out.push(o[key] as string);
          return;
        }
      }
    } else if (Array.isArray(v)) {
      for (const x of v.slice(0, 5)) pushUrl(x);
    }
  };
  if (logo !== undefined) pushUrl(logo);
  for (const key of ['@graph', 'publisher', 'provider', 'brand', 'parentOrganization']) {
    if (rec[key] !== undefined) logoFromJsonLd(rec[key], out, depth + 1);
  }
}

/** A partner's, a payment scheme's, a sub-brand's, an award's or a light-on-dark variant's logo is not the site's own. */
const NOT_OWN_LOGO =
  /partner|client|customer|sponsor|footer|payment|bank[-_ ]?list|brand[-_ ]?list|award|badge|certif|iso[-_ ]?\d|top[-_ ]?\d+|vnpay|momo|zalopay|napas|visa|master[-_ ]?card|jcb|chatbot|(?:^|[^a-z])ai(?:[^a-z]|$)|(?:^|[^a-z])app(?:[^a-z]|$)|myvib|white|trang(?![a-z])|trắng|inverse|negative|reverse|dark[-_ ]?mode|pci|dss|compliant|soc2|gdpr|chung[-_ ]?chi|giai[-_ ]?thuong|sao[-_ ]?vang|danh[-_ ]?hieu|item|slide|carousel|bhtg/i;

/** The words of an organization's name that a logo file or alt text would carry ("techcombank", "vpbank"). */
export function brandTokensOf(...names: string[]): string[] {
  const stop = new Set([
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
  const out = new Set<string>();
  for (const name of names) {
    const folded = name
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      .replace(/đ/gi, 'd')
      .toLowerCase();
    const compactWhole = folded.replace(/[^a-z0-9]+/g, '');
    if (compactWhole.length >= 3 && compactWhole.length <= 24) out.add(compactWhole);
    for (const word of folded.split(/[^a-z0-9]+/)) {
      if (word.length >= 3 && !stop.has(word)) out.add(word);
    }
  }
  return [...out];
}

export function hitsBrand(text: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const compact = text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
  return tokens.some(t => compact.includes(t));
}

/** Whether the tag at `index` sits inside a link to the site's home page (how a header logo is built). */
function insideHomeLink(html: string, index: number, pageUrl: string): boolean {
  const before = html.slice(Math.max(0, index - 400), index);
  const open = before.lastIndexOf('<a');
  if (open < 0 || before.indexOf('</a', open) >= 0) return false;
  const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(before.slice(open));
  const raw = href?.[1] ?? href?.[2];
  if (raw === undefined) return false;
  // "#" and "javascript:" stay on the page; they are no link to the home page.
  if (/^\s*(?:#|javascript:)/i.test(raw)) return false;
  try {
    const u = new URL(decodeEntities(raw), pageUrl);
    const base = new URL(pageUrl);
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
  const out: LogoCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined, source: LogoSource, sizeHint = 0): void => {
    const url = resolveHttpUrl(raw, pageUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push({ url, source, sizeHint });
  };
  const head = html.slice(0, 400_000);

  // 1. JSON-LD
  // Found with plain scans (no regex that reads to the end of the page from every "<script").
  const scriptOpen = /<script\b/gi;
  const scriptClose = /<\/script\b/gi;
  let so: RegExpExecArray | null;
  let ldCount = 0;
  while ((so = scriptOpen.exec(head)) !== null && ldCount < 20) {
    const tagEnd = head.indexOf('>', so.index);
    if (tagEnd < 0) break;
    const openTag = head.slice(so.index, Math.min(tagEnd + 1, so.index + 600));
    scriptOpen.lastIndex = tagEnd + 1;
    if (!/\btype\s*=\s*["']?application\/ld\+json/i.test(openTag)) continue;
    scriptClose.lastIndex = tagEnd + 1;
    const close = scriptClose.exec(head);
    if (!close) break;
    ldCount += 1;
    scriptOpen.lastIndex = close.index;
    try {
      const urls: string[] = [];
      logoFromJsonLd(JSON.parse(head.slice(tagEnd + 1, close.index).trim()), urls);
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
    const brand = hitsBrand(`${label} ${file}`, brandTokens);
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
  while (o + 9 < b.length) {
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
      return { height: (b[o + 5]! << 8) | b[o + 6]!, width: (b[o + 7]! << 8) | b[o + 8]! };
    }
    if (len < 2) return null;
    o += 2 + len;
  }
  return null;
}

function webpSize(b: Uint8Array): { width: number; height: number } | null {
  const kind = ascii(b, 12, 4);
  if (kind === 'VP8 ' && b.length >= 30) {
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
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

/** Whether the text is an SVG: an optional XML declaration, comments and doctype, then "<svg". No backtracking. */
function startsWithSvg(text: string): boolean {
  let i = 0;
  const n = text.length;
  for (let steps = 0; steps < 64; steps += 1) {
    while (i < n && text.charCodeAt(i) <= 32) i += 1;
    if (text.startsWith('<?', i)) {
      const e = text.indexOf('?>', i + 2);
      if (e < 0) return false;
      i = e + 2;
    } else if (text.startsWith('<!--', i)) {
      const e = text.indexOf('-->', i + 4);
      if (e < 0) return false;
      i = e + 3;
    } else if (text.slice(i, i + 9).toLowerCase() === '<!doctype') {
      const e = text.indexOf('>', i + 9);
      if (e < 0) return false;
      i = e + 1;
    } else {
      break;
    }
  }
  return /^<svg[\s>]/i.test(text.slice(i, i + 6));
}

function svgInfo(text: string): ImageInfo | 'unsafe' | null {
  const start = text.search(/<svg[\s>]/i);
  if (start < 0) return null;
  if (
    /<(?:[\w-]+:)?(?:script|foreignObject)[\s>/]|\son[a-z]+\s*=|j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t\s*:/i.test(
      text
    )
  ) {
    return 'unsafe';
  }
  const tag = /<svg\b[^>]*>/i.exec(text.slice(start))?.[0] ?? '';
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

/** What the bytes are, or null when they are not a picture format we accept. */
export function sniffImage(bytes: Uint8Array): ImageInfo | 'unsafe-svg' | null {
  if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') {
    return { format: 'png', width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const size = jpegSize(bytes);
    return size ? { format: 'jpeg', ...size } : null;
  }
  if (bytes.length >= 10 && ascii(bytes, 0, 4) === 'GIF8') {
    return { format: 'gif', width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  if (bytes.length >= 16 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    const size = webpSize(bytes);
    return size ? { format: 'webp', ...size } : null;
  }
  if (bytes.length >= 22 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) {
    const size = icoSize(bytes);
    return size ? { format: 'ico', ...size } : null;
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (startsWithSvg(text)) {
    // The whole file is checked, with character references decoded ("&#106;avascript:").
    const info = svgInfo(decodeEntities(text));
    return info === 'unsafe' ? 'unsafe-svg' : info;
  }
  return null;
}

/** Whether a picture passes, or why not. `source` decides whether an og:image has to prove it is a logo. */
export function judgeLogo(
  image: FetchedImage,
  source: LogoSource,
  brandTokens: readonly string[] = []
): { ok: true; info: ImageInfo } | { ok: false; reason: LogoRejection } {
  if (image.bytes.length >= MAX_LOGO_BYTES) return { ok: false, reason: 'too-large' };
  const info = sniffImage(image.bytes);
  if (info === 'unsafe-svg') return { ok: false, reason: 'unsafe-svg' };
  if (!info) return { ok: false, reason: 'not-an-image' };
  if (PLACEHOLDER_NAME.test(image.url.split(/[?#]/)[0]!.split('/').slice(-2).join('/'))) {
    return { ok: false, reason: 'placeholder' };
  }
  if (info.format !== 'svg' && image.bytes.length < MIN_RASTER_BYTES) {
    return { ok: false, reason: 'tiny-file' };
  }
  if (info.width !== null && info.height !== null) {
    if (info.width <= 1 || info.height <= 1) return { ok: false, reason: 'placeholder' };
    const short = Math.min(info.width, info.height);
    const long = Math.max(info.width, info.height);
    // A pinned logo was looked at by a person: its size is theirs to judge (an SVG's declared size
    // is only its viewBox, not a resolution).
    if (short < MIN_SHORT_SIDE && source !== 'pinned') return { ok: false, reason: 'too-small' };
    if (long / short > MAX_ASPECT) return { ok: false, reason: 'too-wide' };
    if (source === 'og-image') {
      const name = image.url.split(/[?#]/)[0]!.split('/').pop() ?? '';
      // A share picture is big; a logo placed there is small. A big og:image is a banner whatever
      // its file name says ("seoLogo.png" of HDBank is 835x835 with a campaign on it): DOS/Rate#3665.
      if (long > OG_MAX_SIDE) return { ok: false, reason: 'not-a-logo' };
      const namesLogo = /logo|brand|biểu|bieu|thuong-?hieu/i.test(name);
      // A banner or a stock share picture is no logo. An og:image counts only when its file name
      // says "logo", or carries the organization's name and the picture is near square.
      const namesBrand = hitsBrand(name, brandTokens) && long / short <= 1.5;
      if (!namesLogo && !namesBrand) return { ok: false, reason: 'not-a-logo' };
      // 1200x630 and its kin is the share-card size: a logo placed on a banner is no logo.
      const ratio = long / short;
      if (info.width! > info.height! && ratio >= 1.85 && ratio <= 1.95) {
        return { ok: false, reason: 'not-a-logo' };
      }
    }
  } else if (source === 'og-image') {
    const name = image.url.split(/[?#]/)[0]!.split('/').pop() ?? '';
    if (!/logo|brand/i.test(name) && !hitsBrand(name, brandTokens)) {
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
  const rejected: Array<{ url: string; source: LogoSource; reason: LogoRejection }> = [];
  let siteHost = '';
  try {
    siteHost = registrableHost(new URL(siteUrl).hostname);
  } catch {
    siteHost = '';
  }
  for (const c of candidates) {
    let host = '';
    try {
      host = new URL(c.url).hostname;
    } catch {
      continue;
    }
    if (isAggregatorHost(host)) {
      rejected.push({ url: c.url, source: c.source, reason: 'aggregator' });
      continue;
    }
    const image = await deps.fetchImage(c.url);
    if (!image) {
      rejected.push({ url: c.url, source: c.source, reason: 'fetch-failed' });
      continue;
    }
    const verdict = judgeLogo(image, c.source, deps.brandTokens ?? []);
    if (!verdict.ok) {
      rejected.push({ url: c.url, source: c.source, reason: verdict.reason });
      continue;
    }
    // A redirect can end on an aggregator: the final URL counts too.
    let finalHost = host;
    try {
      finalHost = new URL(image.url).hostname;
    } catch {
      // keep the candidate's host
    }
    if (isAggregatorHost(finalHost)) {
      rejected.push({ url: c.url, source: c.source, reason: 'aggregator' });
      continue;
    }
    // A redirect can end on plain http: that would be mixed content on rate.vn.
    if (!image.url.startsWith('https://')) {
      rejected.push({ url: c.url, source: c.source, reason: 'insecure' });
      continue;
    }
    return {
      logo: {
        url: image.url,
        source: c.source,
        format: verdict.info.format,
        width: verdict.info.width,
        height: verdict.info.height,
        sameSite: siteHost !== '' && registrableHost(finalHost) === siteHost,
      },
      rejected,
      candidates: candidates.length,
    };
  }
  return { logo: null, rejected, candidates: candidates.length };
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

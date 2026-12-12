/**
 * Brand-mismatch guard for entity matching and listing ingestion (DOS/Rate#3676).
 *
 * Compares an offer's brand against a target master/Item brand only when both sides
 * name concrete brands. Generic/unknown placeholders ("Khác", "Other", "Unknown",
 * "No Brand", "OEM", empty/null) pass through without false rejection, while
 * spelling, diacritic, punctuation, corporate-suffix, and canonical brand-family
 * variants (e.g. Apple / Apple Inc., Xiaomi / Redmi / POCO, NOW / NOW Foods)
 * resolve to the same identity.
 *
 * Non-Latin brand strings without ASCII letters/digits normalize to `null` (fail-open
 * for conflict checks so non-Latin brand names are not falsely rejected).
 */

const MAX_BRAND_INPUT_LENGTH = 512;
const MAX_ERROR_TEXT_LENGTH = 200;
const MAX_SUFFIX_STRIP_PASSES = 6;

const UNKNOWN_BRAND_COMPACT: ReadonlySet<string> = new Set([
  'khac',
  'other',
  'others',
  'unknown',
  'nobrand',
  'nonbrand',
  'oem',
  'odm',
  'generic',
  'unbranded',
  'none',
  'na',
  'null',
  'undefined',
  'khongco',
  'khongro',
  'khongthuonghieu',
  'khongnhanhieu',
  'khongcothuonghieu',
  'khongrothuonghieu',
  'thuonghieukhac',
  'hangkhac',
  'khongxacdinh',
  'chuaro',
  'dangcapnhat',
  'chuacapnhat',
]);

/** Non-brand entity namespace prefixes used in `item_key` / `model_key`. */
const NON_BRAND_KEY_PREFIXES: ReadonlySet<string> = new Set([
  'place',
  'places',
  'bank',
  'banks',
  'provider',
  'providers',
  'chain',
  'chains',
  'org',
  'orgs',
  'organization',
  'service',
  'services',
  'project',
  'projects',
  'developer',
  'contractor',
  'khac',
  'other',
  'unknown',
]);

/** Trailing two-token corporate/regional suffixes stripped when a stem remains. */
const TRAILING_TWO_TOKEN_SUFFIXES: ReadonlyArray<readonly [string, string]> = [
  ['viet', 'nam'],
  ['co', 'ltd'],
  ['pte', 'ltd'],
];

/** Trailing single-token corporate/regional/storefront suffixes stripped when a stem remains. */
const TRAILING_SINGLE_TOKEN_SUFFIXES: ReadonlySet<string> = new Set([
  'inc',
  'incorporated',
  'corp',
  'corporation',
  'ltd',
  'limited',
  'llc',
  'plc',
  'gmbh',
  'co',
  'company',
  'electronics',
  'vietnam',
  'vina',
  'vn',
  'global',
  'official',
  'flagship',
  'store',
  'shop',
  'mall',
]);

/**
 * Canonical brand-family and alias map aligned with `ProductNormalizer`
 * (`BRAND_LINES`, `AUDIO_BRAND_PATTERNS`, `WAVE_E3_BRAND_PATTERNS`, hardware/camera
 * sub-brand rules). Distinct or spun-off brands (e.g. Honor vs Huawei, OPPO vs
 * Vivo/OnePlus/Realme, Apple vs Beats) intentionally remain separate identities.
 */
const BRAND_ALIAS_MAP: ReadonlyMap<string, string> = new Map<string, string>([
  // Xiaomi family (BRAND_LINES + Mijia)
  ['xiaomi', 'xiaomi'],
  ['redmi', 'xiaomi'],
  ['poco', 'xiaomi'],
  ['mi', 'xiaomi'],
  ['mijia', 'xiaomi'],
  ['xiaomimijia', 'xiaomi'],
  ['xiaomimi', 'xiaomi'],
  ['xiaomiredmi', 'xiaomi'],
  ['xiaomipoco', 'xiaomi'],
  ['redmibyxiaomi', 'xiaomi'],
  ['pocobyxiaomi', 'xiaomi'],
  // Samsung line alias
  ['samsung', 'samsung'],
  ['samsunggalaxy', 'samsung'],
  // Nothing / CMF (BRAND_LINES)
  ['nothing', 'nothing'],
  ['cmf', 'nothing'],
  ['cmfbynothing', 'nothing'],
  ['nothingcmf', 'nothing'],
  // Anker / Soundcore (BRAND_LINES & AUDIO_BRAND_PATTERNS)
  ['anker', 'anker'],
  ['soundcore', 'anker'],
  ['ankersoundcore', 'anker'],
  ['soundcorebyanker', 'anker'],
  // Beats (AUDIO_BRAND_PATTERNS; kept distinct from Apple)
  ['beats', 'beats'],
  ['beatsbydrdre', 'beats'],
  ['beatsbydre', 'beats'],
  ['powerbeats', 'beats'],
  // Bang & Olufsen (AUDIO_BRAND_PATTERNS)
  ['bangolufsen', 'bangolufsen'],
  ['bangandolufsen', 'bangolufsen'],
  ['bando', 'bangolufsen'],
  ['beoplay', 'bangolufsen'],
  // Bowers & Wilkins (AUDIO_BRAND_PATTERNS)
  ['bowerswilkins', 'bowerswilkins'],
  ['bowersandwilkins', 'bowerswilkins'],
  // LocknLock (product-normalizer.ts Lock & Lock -> LocknLock)
  ['locknlock', 'locknlock'],
  ['lockandlock', 'locknlock'],
  // NOW Foods (WAVE_E3_BRAND_PATTERNS + live catalog alias NOW / NOW Foods)
  ['now', 'nowfoods'],
  ['nowfoods', 'nowfoods'],
  // Kirkland Signature (WAVE_E3_BRAND_PATTERNS)
  ['kirkland', 'kirklandsignature'],
  ['kirklandsignature', 'kirklandsignature'],
  // Philips / Philips Avent (WAVE_E3_BRAND_PATTERNS)
  ['philips', 'philips'],
  ['philipsavent', 'philips'],
  ['avent', 'philips'],
  // Nestle / Nestle NAN (WAVE_E3_BRAND_PATTERNS)
  ['nestle', 'nestle'],
  ['nestlenan', 'nestle'],
  ['nan', 'nestle'],
  // The Ordinary (WAVE_E3_BRAND_PATTERNS)
  ['theordinary', 'theordinary'],
  ['ordinary', 'theordinary'],
  // Rascal + Friends (WAVE_E3_BRAND_PATTERNS)
  ['rascalfriends', 'rascalfriends'],
  ['rascalplusfriends', 'rascalfriends'],
  ['rascalandfriends', 'rascalfriends'],
  // Romand (WAVE_E3_BRAND_PATTERNS)
  ['romand', 'romand'],
  ['romnd', 'romand'],
  ['romandnd', 'romand'],
  // Enfamil / Enfagrow (WAVE_E3_BRAND_PATTERNS)
  ['enfamil', 'enfamil'],
  ['enfagrow', 'enfamil'],
  ['enfa', 'enfamil'],
  // Cosmetics / personal care marketplace structured variants
  ['loreal', 'loreal'],
  ['lorealparis', 'loreal'],
  ['maybelline', 'maybelline'],
  ['maybellinenewyork', 'maybelline'],
  ['vichy', 'vichy'],
  ['vichylaboratoires', 'vichy'],
  ['nivea', 'nivea'],
  ['niveamen', 'nivea'],
  ['rohto', 'rohto'],
  ['rohtomentholatum', 'rohto'],
  ['mentholatum', 'rohto'],
  // Hardware / camera vendor sub-brands aligned with ProductNormalizer
  ['hp', 'hp'],
  ['hewlettpackard', 'hp'],
  ['asus', 'asus'],
  ['asustek', 'asus'],
  ['rog', 'asus'],
  ['asusrog', 'asus'],
  ['tuf', 'asus'],
  ['tufgaming', 'asus'],
  ['asustuf', 'asus'],
  ['asustufgaming', 'asus'],
  ['proart', 'asus'],
  ['asusproart', 'asus'],
  ['dell', 'dell'],
  ['alienware', 'dell'],
  ['acer', 'acer'],
  ['predator', 'acer'],
  ['gigabyte', 'gigabyte'],
  ['aorus', 'gigabyte'],
  ['benq', 'benq'],
  ['zowie', 'benq'],
  ['fujifilm', 'fujifilm'],
  ['fuji', 'fujifilm'],
  ['instax', 'fujifilm'],
  // Service brands whose regional suffix is part of the canonical brand identity
  ['pavietnam', 'pavietnam'],
]);

/**
 * Marketplace/storefront and country-of-origin strings that retailers sometimes place in
 * raw `product.brand` (aligned with `STRUCTURED_BRAND_DISALLOWED_SLUGS`). Ignored when
 * falling back from an unknown normalized brand to the raw scraped `product.brand` field.
 */
const NON_BRAND_STRUCTURED_COMPACT: ReadonlySet<string> = new Set([
  'chinhhang',
  'hangchinhhang',
  'hangnhapkhau',
  'hangnoidia',
  'hangnoidiatrung',
  'hangnoidiatrungquoc',
  'hangnoidianhat',
  'hangxachtay',
  'xachtay',
  'noidia',
  'noidiatrung',
  'noidiatrungquoc',
  'noidianhat',
  'vietnam',
  'vina',
  'hanquoc',
  'nhatban',
  'trungquoc',
  'uc',
  'my',
  'phap',
  'duc',
  'combo',
  'giasi',
  'tiki',
  'tikitrading',
  'shopee',
  'shopeemall',
  'lazada',
  'lazadamall',
  'lazmall',
  'tiktok',
  'tiktokshop',
  'sendo',
  'dienmayxanh',
  'dmx',
  'dienmaycholon',
  'dienmayhc',
  'nguyenkim',
  'pico',
  'mediamart',
  'fptshop',
  'fstudio',
  'thegioididong',
  'tgdd',
  'topzone',
  'cellphones',
  'hoangha',
  'hoanghamobile',
  'viettelstore',
  'didongviet',
  'phongvu',
  'gearvn',
  'shopdunk',
  'hacom',
  'hanoicomputer',
  'clickbuy',
  'memoryzone',
  'anphat',
  'anphatpc',
  'anphatcomputer',
  'avakids',
  'pharmacity',
  'kidsplaza',
  'concung',
  'hasaki',
  'watsons',
  'guardian',
]);

function stripLoneSurrogates(value: string): string {
  const maybe = value as string & { toWellFormed?: () => string };
  if (typeof maybe.toWellFormed === 'function') {
    return maybe.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function capErrorText(value: string): string {
  const clean = stripLoneSurrogates(value)
    .replace(/\p{Cc}+/gu, ' ')
    .trim();
  return clean.length > MAX_ERROR_TEXT_LENGTH
    ? `${clean.slice(0, MAX_ERROR_TEXT_LENGTH)}...`
    : clean;
}

function tokenizeBrand(raw: unknown): { tokens: string[]; rawCompact: string } | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const bounded = raw.length > MAX_BRAND_INPUT_LENGTH ? raw.slice(0, MAX_BRAND_INPUT_LENGTH) : raw;
  const folded = stripLoneSurrogates(bounded)
    .replace(/\p{Cc}+/gu, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .trim();
  if (!folded) return null;

  const prepared = folded
    // Match slugify(): "One+" -> "one plus" without turning spaced "+" ("Rascal + Friends") into a word.
    .replace(/(?<=[a-z0-9])\+(?![a-z0-9])/g, ' plus ')
    // Normalize ampersands so "B&O" -> "bando" and "Bang & Olufsen" == "Bang and Olufsen".
    .replace(/&/g, ' and ')
    // Drop apostrophes inside contractions/possessives ("L'Oréal" -> "loreal", "Paula's" -> "paulas").
    .replace(/['’`]/g, '')
    // Split remaining punctuation into spaces.
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (!prepared) return null;

  const tokens = prepared.split(' ').filter(Boolean);
  if (tokens.length === 0) return null;

  return { tokens, rawCompact: tokens.join('') };
}

function isAllGenericSuffixTokens(tokens: readonly string[]): boolean {
  let idx = 0;
  while (idx < tokens.length) {
    let matchedTwo = false;
    if (idx + 1 < tokens.length) {
      const a = tokens[idx]!;
      const b = tokens[idx + 1]!;
      for (const [sa, sb] of TRAILING_TWO_TOKEN_SUFFIXES) {
        if (a === sa && b === sb) {
          idx += 2;
          matchedTwo = true;
          break;
        }
      }
    }
    if (matchedTwo) continue;
    if (TRAILING_SINGLE_TOKEN_SUFFIXES.has(tokens[idx]!)) {
      idx += 1;
      continue;
    }
    return false;
  }
  return tokens.length > 0;
}

/**
 * Normalizes a brand string to a canonical lowercase alphanumeric identity key,
 * or returns `null` when the value is empty, non-string, or an unknown/generic
 * placeholder ("Khác", "Other", "Unknown", "No Brand", "OEM", "Official Store", etc.).
 */
export function normalizeBrandIdentity(raw: unknown): string | null {
  const tokenized = tokenizeBrand(raw);
  if (!tokenized) return null;

  const { tokens, rawCompact } = tokenized;
  if (UNKNOWN_BRAND_COMPACT.has(rawCompact)) return null;

  // Preserve explicit brand aliases whose canonical form includes a regional/corporate token
  // (e.g. "P.A Việt Nam" -> "pavietnam") before suffix stripping runs.
  const exactAlias = BRAND_ALIAS_MAP.get(rawCompact);
  if (exactAlias) return exactAlias;

  // Reject pure generic storefront/corporate strings ("Official Store", "Flagship Shop", etc.).
  if (isAllGenericSuffixTokens(tokens)) return null;

  // Strip trailing corporate/regional/storefront suffixes while keeping at least one token.
  for (let pass = 0; pass < MAX_SUFFIX_STRIP_PASSES && tokens.length > 1; pass += 1) {
    let stripped = false;
    if (tokens.length > 2) {
      const prev = tokens[tokens.length - 2]!;
      const last = tokens[tokens.length - 1]!;
      for (const [a, b] of TRAILING_TWO_TOKEN_SUFFIXES) {
        if (prev === a && last === b) {
          tokens.pop();
          tokens.pop();
          stripped = true;
          break;
        }
      }
    }
    if (stripped) continue;
    const last = tokens[tokens.length - 1]!;
    if (TRAILING_SINGLE_TOKEN_SUFFIXES.has(last)) {
      tokens.pop();
      stripped = true;
    }
    if (!stripped) break;
  }

  const compact = tokens.join('');
  if (!compact || UNKNOWN_BRAND_COMPACT.has(compact)) return null;

  return BRAND_ALIAS_MAP.get(compact) ?? compact;
}

/**
 * Returns `true` when `raw` does not name a concrete brand (empty, null/undefined,
 * non-string, or generic placeholders such as "Khác", "Other", "Unknown",
 * "No Brand", "OEM", "Official Store").
 */
export function isUnknownBrand(raw: unknown): boolean {
  return normalizeBrandIdentity(raw) === null;
}

/**
 * Picks the concrete offer brand for master-brand comparison: prefers the normalized
 * candidate brand (which is what `rate.products.brand` stores and takes precedence over
 * noisy marketplace parent-company dropdowns such as Rohto/Unilever/L'Oréal), falling back
 * to the raw scraped `product.brand` only when it names a concrete brand (not an unknown
 * placeholder, pure storefront phrase, or marketplace/retailer chain name).
 */
export function resolveOfferBrandForMatch(
  candidateBrand: unknown,
  rawProductBrand?: unknown
): string | undefined {
  if (typeof candidateBrand === 'string' && !isUnknownBrand(candidateBrand)) {
    return candidateBrand;
  }
  if (typeof rawProductBrand === 'string') {
    const tokenized = tokenizeBrand(rawProductBrand);
    if (!tokenized) return undefined;
    // Check pre-strip compact text first so storefront suffixes on chains ("Viettel Store",
    // "Gear VN", "FPT Shop", "Shopee Mall") are recognized as retail chains, not brands.
    if (NON_BRAND_STRUCTURED_COMPACT.has(tokenized.rawCompact)) {
      return undefined;
    }
    const normalizedRaw = normalizeBrandIdentity(rawProductBrand);
    if (normalizedRaw && !NON_BRAND_STRUCTURED_COMPACT.has(normalizedRaw)) {
      return rawProductBrand;
    }
  }
  return undefined;
}

/**
 * Extracts the leading brand segment from a `brand:model` or `brand:model:variant` key,
 * returning `null` for non-brand namespace prefixes (`place:*`, `bank:*`, `provider:*`, etc.).
 */
export function brandFromModelKey(key: unknown): string | null {
  if (typeof key !== 'string' || key.length === 0) return null;
  const bounded = key.length > MAX_BRAND_INPUT_LENGTH ? key.slice(0, MAX_BRAND_INPUT_LENGTH) : key;
  const colonIdx = bounded.indexOf(':');
  if (colonIdx <= 0) return null;
  const segment = bounded.slice(0, colonIdx).trim();
  if (!segment) return null;
  const tokenized = tokenizeBrand(segment);
  if (!tokenized || NON_BRAND_KEY_PREFIXES.has(tokenized.rawCompact)) {
    return null;
  }
  return segment;
}

/**
 * Resolves a row's concrete brand from its explicit `brand` column when concrete,
 * falling back to the leading brand segment of its `item_key`/`model_key` when `brand`
 * is absent, empty, or an unknown placeholder ("Unknown", "Khác", etc.).
 */
export function resolveRowBrand(brand: unknown, key?: unknown): string | null {
  if (typeof brand === 'string' && !isUnknownBrand(brand)) {
    return brand;
  }
  const fromKey = brandFromModelKey(key);
  if (fromKey && !isUnknownBrand(fromKey)) {
    return fromKey;
  }
  return null;
}

/**
 * Returns `true` when both `offerBrand` and `masterBrand` are concrete brands
 * that resolve to different canonical identities. Unknown/generic brands on either
 * side never trigger a conflict.
 */
export function brandsConflict(offerBrand: unknown, masterBrand: unknown): boolean {
  const normOffer = normalizeBrandIdentity(offerBrand);
  if (!normOffer) return false;
  const normMaster = normalizeBrandIdentity(masterBrand);
  if (!normMaster) return false;
  return normOffer !== normMaster;
}

/**
 * Raised when an offer with a concrete brand is about to be linked to a master
 * product or Item carrying a different concrete brand (DOS/Rate#3676).
 */
export class BrandMismatchError extends Error {
  public readonly code = 'BRAND_MISMATCH' as const;
  public readonly offerBrand: string;
  public readonly masterBrand: string;
  public readonly target: string;

  constructor(offerBrand: string, masterBrand: string, target: string) {
    const safeOffer = capErrorText(offerBrand);
    const safeMaster = capErrorText(masterBrand);
    const safeTarget = capErrorText(target);
    super(
      `Offer brand ${JSON.stringify(safeOffer)} conflicts with master brand ${JSON.stringify(safeMaster)} (${safeTarget})`
    );
    this.name = 'BrandMismatchError';
    this.offerBrand = offerBrand;
    this.masterBrand = masterBrand;
    this.target = target;
  }
}

/**
 * Deterministic, fail-closed extraction of canonical `custom_fields` from raw Vietnamese
 * retailer marketplace attributes (`rate.products.attributes`) across all 10 Wave E product
 * categories (DOS/Rate#4240).
 *
 * Pure module: no I/O, no LLM, linear-time bounded regexes, prototype-pollution-safe own
 * property access, and strict category scoping. Conflicting values within a single listing
 * drop the conflicted key unless an explicit higher-priority attribute supersedes a lower
 * one (for example, `Dung tích sử dụng` over `Dung tích tổng`).
 */

export type MarketplaceCustomFieldValue = string | number | boolean;
export type MarketplaceCustomFields = Record<string, MarketplaceCustomFieldValue>;

export interface MarketplaceAttributeExtractionResult {
  readonly fields: MarketplaceCustomFields;
  readonly conflictedKeys: ReadonlySet<string>;
}

const MAX_ATTRIBUTES = 200;
const MAX_ATTR_NAME_LEN = 80;
const MAX_ATTR_VALUE_LEN = 300;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

const GENERIC_SENTINEL_RE =
  /^(?:-{1,3}|[\u2013\u2014]|n\/?a|no|none|null|undefined|khong|khong\s{1,2}co|khong\s{1,2}ro|chua\s{1,2}ro|chua\s{1,2}cap\s{1,2}nhat|dang\s{1,2}cap\s{1,2}nhat|khac|tuy\s{1,2}chon|tuy\s{1,2}lo(?:\s{1,2}hang)?|nhieu\s{1,2}nuoc|unknown|other|others)$/i;

const BOOLEAN_SENTINEL_RE =
  /^(?:-{1,3}|[\u2013\u2014]|n\/?a|none|null|undefined|khong\s{1,2}ro|chua\s{1,2}ro|chua\s{1,2}cap\s{1,2}nhat|dang\s{1,2}cap\s{1,2}nhat|khac|tuy\s{1,2}chon|unknown|other|others)$/i;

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

function readOwnStringProp(obj: unknown, key: string): string | undefined {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
    const val = obj[key];
    return typeof val === 'string' ? val : undefined;
  } catch {
    return undefined;
  }
}

function cleanText(raw: string, maxLen: number): string {
  return raw
    .slice(0, maxLen * 4)
    .replace(/\p{Cc}/gu, ' ')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function foldDiacritics(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function foldAttrName(rawName: string): string {
  const cleaned = cleanText(rawName, MAX_ATTR_NAME_LEN).replace(/[:.\s-]+$/u, '');
  return foldDiacritics(cleaned).replace(/\s+/g, ' ').trim();
}

function isGenericSentinel(foldedValue: string): boolean {
  return !foldedValue || GENERIC_SENTINEL_RE.test(foldedValue);
}

function isBooleanSentinel(foldedValue: string): boolean {
  return !foldedValue || BOOLEAN_SENTINEL_RE.test(foldedValue);
}

function parseBoundedNumber(
  raw: string | undefined,
  min: number,
  max: number
): number | undefined {
  if (!raw) return undefined;
  const val = Number.parseFloat(raw.replace(',', '.'));
  return Number.isFinite(val) && val >= min && val <= max ? val : undefined;
}

function formatNormalizedDecimal(raw: string): string {
  const num = Number.parseFloat(raw.replace(',', '.'));
  return Number.isFinite(num) ? String(num) : raw.replace(',', '.');
}

interface NormalizedAttribute {
  readonly rawName: string;
  readonly foldedName: string;
  readonly rawValue: string;
  readonly foldedValue: string;
}

function readNormalizedAttributes(attributes: unknown): NormalizedAttribute[] {
  if (!Array.isArray(attributes)) return [];
  let length: number;
  try {
    length = attributes.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(length) || length <= 0) return [];
  const limit = Math.min(length, MAX_ATTRIBUTES);
  const out: NormalizedAttribute[] = [];
  for (let i = 0; i < limit; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(attributes, i)) continue;
    let entry: unknown;
    try {
      entry = attributes[i];
    } catch {
      continue;
    }
    const nameStr = readOwnStringProp(entry, 'name');
    const valueStr = readOwnStringProp(entry, 'value');
    if (nameStr === undefined || valueStr === undefined) continue;
    const rawName = cleanText(nameStr, MAX_ATTR_NAME_LEN);
    if (!rawName || rawName.startsWith('custom:')) continue;
    const rawValue = cleanText(valueStr, MAX_ATTR_VALUE_LEN);
    if (!rawValue) continue;
    out.push({
      rawName,
      foldedName: foldAttrName(rawName),
      rawValue,
      foldedValue: foldDiacritics(rawValue),
    });
  }
  return out;
}

interface FieldSlot {
  priority: number;
  value: MarketplaceCustomFieldValue;
  conflicted: boolean;
}

class FieldAccumulator {
  private readonly slots = new Map<string, FieldSlot>();

  record(key: string, value: MarketplaceCustomFieldValue, priority = 0): void {
    if (UNSAFE_KEYS.has(key)) return;
    const existing = this.slots.get(key);
    if (!existing) {
      this.slots.set(key, { priority, value, conflicted: false });
      return;
    }
    if (priority > existing.priority) {
      this.slots.set(key, { priority, value, conflicted: false });
      return;
    }
    if (priority < existing.priority) {
      return;
    }
    if (!existing.conflicted && !Object.is(existing.value, value)) {
      existing.conflicted = true;
    }
  }

  finalizeDetailed(): MarketplaceAttributeExtractionResult {
    const fields: MarketplaceCustomFields = {};
    const conflictedKeys = new Set<string>();
    for (const [key, slot] of this.slots.entries()) {
      if (UNSAFE_KEYS.has(key)) continue;
      if (slot.conflicted) {
        conflictedKeys.add(key);
      } else {
        fields[key] = slot.value;
      }
    }
    return { fields, conflictedKeys };
  }

  finalize(): MarketplaceCustomFields {
    return this.finalizeDetailed().fields;
  }
}

// ---------------------------------------------------------------------------
// Shared parsers (inverter, volume/weight, origin country)
// ---------------------------------------------------------------------------

const INVERTER_NEG_PHRASE_RE =
  /(?<![a-z0-9])(?:non[\s-]{0,2}(?:inverter|bien\s{1,2}tan)|khong(?:\s{1,2}(?:co|dung|trang\s{1,2}bi|su\s{1,2}dung|phai))?\s{1,2}(?:inverter|bien\s{1,2}tan)|(?:may|dieu\s{1,2}hoa|may\s{1,2}lanh|tu\s{1,2}lanh|may\s{1,2}giat|loai|(?:1|2|mot|hai)[\s-]{1,2}chieu)\s{1,2}thuong|mono)(?![a-z0-9])/gi;

const INVERTER_POS_PHRASE_RE =
  /(?<![a-z0-9])(?:(?:eco|twin|smart|dual|digital|pro|turbo|ai|super)?inverter|bien\s{1,2}tan)(?![a-z0-9])/i;

const BARE_NO_RE = /^(?:khong|khong\s{1,2}co|no|false)$/i;
const BARE_YES_RE = /^(?:co|yes|true)$/i;

function parseInverterValue(foldedValue: string, allowBareYesNo: boolean): boolean | undefined {
  if (isBooleanSentinel(foldedValue)) return undefined;

  if (allowBareYesNo) {
    if (BARE_NO_RE.test(foldedValue)) return false;
    if (BARE_YES_RE.test(foldedValue)) return true;
  }

  INVERTER_NEG_PHRASE_RE.lastIndex = 0;
  const hasNegative = INVERTER_NEG_PHRASE_RE.test(foldedValue);
  if (hasNegative) {
    // Strip matched negative phrases to detect self-contradictory values like
    // "Có Inverter / Không Inverter".
    INVERTER_NEG_PHRASE_RE.lastIndex = 0;
    const remainder = foldedValue.replace(INVERTER_NEG_PHRASE_RE, ' ');
    if (INVERTER_POS_PHRASE_RE.test(remainder)) {
      return undefined;
    }
    return false;
  }

  if (INVERTER_POS_PHRASE_RE.test(foldedValue)) {
    return true;
  }

  // Never map generic "Chế độ Eco" / "Tiết kiệm điện" without explicit Inverter.
  return undefined;
}

const COMPARATOR_PREFIX_RE =
  /(?:<=|>=|<|>|(?<![a-z0-9])(?:duoi|tren|toi\s{1,2}thieu|toi\s{1,2}da|tu\s{1,2}\d{1,4}|hon)(?![a-z0-9]))/i;

function formatBoundedVolumeOrWeight(rawNum: string, rawUnit: string): string | undefined {
  const unitLower = rawUnit.toLowerCase();
  const val = parseBoundedNumber(rawNum, 0.1, 10_000);
  if (val === undefined) return undefined;
  const normalizedNum = formatNormalizedDecimal(rawNum);
  if (unitLower === 'ml') {
    return val >= 1 && val <= 10_000 ? `${normalizedNum}ml` : undefined;
  }
  if (unitLower === 'g' || unitLower === 'gr' || unitLower === 'gram' || unitLower === 'grams') {
    return val >= 0.1 && val <= 10_000 ? `${normalizedNum}g` : undefined;
  }
  if (
    unitLower === 'l' ||
    unitLower === 'lít' ||
    unitLower === 'lit' ||
    unitLower === 'liter' ||
    unitLower === 'liters' ||
    unitLower === 'litre' ||
    unitLower === 'litres'
  ) {
    return val >= 0.1 && val <= 20 ? `${normalizedNum}L` : undefined;
  }
  if (unitLower === 'kg') {
    return val >= 0.1 && val <= 50 ? `${normalizedNum}kg` : undefined;
  }
  return undefined;
}

const ORIGIN_SENTINEL_RE =
  /(?<![\p{L}\d])(?:nhi[eề]u\s{1,2}(?:n[uư][oơớ]c|qu[oố]c\s{1,2}gia)|t[uù]y\s{1,2}(?:theo\s{1,2})?(?:l[oô](?:\s{1,2}h[aà]ng)?|[đd][oơợ]t)|[đd]ang\s{1,2}c[aậ]p\s{1,2}nh[aậ]t|ch[uư]a\s{1,2}(?:c[aậ]p\s{1,2}nh[aậ]t|r[oõ])|kh[oô]ng\s{1,2}r[oõ]|kh[aá]c|ch[aâ]u\s{1,2}[aâ]u|europe|eu|various|multiple|unknown|others?|n\/?a)(?![\p{L}\d])/iu;

const ORIGIN_SPLIT_RE =
  /[,;/|&]|(?<![\p{L}\d])(?:ho[aặ]c|v[aà]|or|and)(?![\p{L}\d])/iu;

const ORIGIN_ISO_CODES: Readonly<Record<string, string>> = {
  vn: 'Vietnam',
  jp: 'Japan',
  kr: 'South Korea',
  fr: 'France',
  de: 'Germany',
  us: 'USA',
  usa: 'USA',
  au: 'Australia',
  ch: 'Switzerland',
  uk: 'UK',
  gb: 'UK',
  ca: 'Canada',
  nz: 'New Zealand',
  th: 'Thailand',
  sg: 'Singapore',
  nl: 'Netherlands',
  it: 'Italy',
  es: 'Spain',
  cn: 'China',
  tw: 'Taiwan',
  ie: 'Ireland',
  dk: 'Denmark',
  pl: 'Poland',
  be: 'Belgium',
  se: 'Sweden',
  at: 'Austria',
  id: 'Indonesia',
  in: 'India',
  ru: 'Russia',
  cz: 'Czechia',
};

const MARKETPLACE_ORIGIN_COUNTRY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:vi[eệ]t\s{1,2}nam|viet\s{0,1}nam)(?![\p{L}\d])/iu, 'Vietnam'],
  [/(?<![\p{L}\d])(?:nh[aậ]t\s{1,2}b[aả]n|japan)(?![\p{L}\d])/iu, 'Japan'],
  [/(?<![\p{L}\d])nh[aậ]t(?![\p{L}\d])/iu, 'Japan'],
  [
    /(?<![\p{L}\d])(?:h[aà]n\s{1,2}qu[oố]c|south\s{1,2}korea|republic\s{1,2}of\s{1,2}korea|korea)(?![\p{L}\d])/iu,
    'South Korea',
  ],
  [/(?<![\p{L}\d])h[aà]n(?![\p{L}\d])/iu, 'South Korea'],
  [/(?<![\p{L}\d])(?:france|ph[aá]p)(?![\p{L}\d])/iu, 'France'],
  [/(?<![\p{L}\d])(?:germany|đ[uứ]c)(?![\p{L}\d])/iu, 'Germany'],
  [
    /(?<![\p{L}\d])(?:u\.?s\.?a\.?|united\s{1,2}states(?:\s{1,2}of\s{1,2}america)?|america|hoa\s{1,2}k[yỳ])(?![\p{L}\d])/iu,
    'USA',
  ],
  [/(?<![\p{L}\d])m[ỹĩ](?![\p{L}\d])/iu, 'USA'],
  [/(?<![\p{L}\d])(?:australia|úc)(?![\p{L}\d])/iu, 'Australia'],
  [/(?<![\p{L}\d])(?:th[uụ]y\s{1,2}s[iĩy]|switzerland|swiss)(?![\p{L}\d])/iu, 'Switzerland'],
  [
    /(?<![\p{L}\d])(?:united\s{1,2}kingdom|great\s{1,2}britain|v[uư][oơ]ng\s{1,2}qu[oố]c\s{1,2}anh|anh\s{1,2}qu[oố]c|england)(?![\p{L}\d])/iu,
    'UK',
  ],
  [/(?<![\p{L}\d])anh(?![\p{L}\d])/iu, 'UK'],
  [/(?<![\p{L}\d])canada(?![\p{L}\d])/iu, 'Canada'],
  [/(?<![\p{L}\d])new\s{1,2}zealand(?![\p{L}\d])/iu, 'New Zealand'],
  [/(?<![\p{L}\d])(?:th[aá]i\s{1,2}lan|thailand)(?![\p{L}\d])/iu, 'Thailand'],
  [/(?<![\p{L}\d])singapore(?![\p{L}\d])/iu, 'Singapore'],
  [/(?<![\p{L}\d])(?:h[aà]\s{1,2}lan|netherlands|holland)(?![\p{L}\d])/iu, 'Netherlands'],
  [/(?<![\p{L}\d])(?:italy|italia)(?![\p{L}\d])/iu, 'Italy'],
  [/(?<![\p{L}\d])ý(?![\p{L}\d])/iu, 'Italy'],
  [/(?<![\p{L}\d])(?:t[aâ]y\s{1,2}ban\s{1,2}nha|spain)(?![\p{L}\d])/iu, 'Spain'],
  [/(?<![\p{L}\d])(?:trung\s{1,2}qu[oố]c|china)(?![\p{L}\d])/iu, 'China'],
  [/(?<![\p{L}\d])(?:[đd][aà]i\s{1,2}loan|taiwan)(?![\p{L}\d])/iu, 'Taiwan'],
  [/(?<![\p{L}\d])malaysia(?![\p{L}\d])/iu, 'Malaysia'],
  [/(?<![\p{L}\d])ireland(?![\p{L}\d])/iu, 'Ireland'],
  [/(?<![\p{L}\d])(?:[đd]an\s{1,2}m[aạ]ch|denmark)(?![\p{L}\d])/iu, 'Denmark'],
  [/(?<![\p{L}\d])(?:ba\s{1,2}lan|poland)(?![\p{L}\d])/iu, 'Poland'],
  [/(?<![\p{L}\d])(?:belgium|bỉ)(?![\p{L}\d])/iu, 'Belgium'],
  [/(?<![\p{L}\d])(?:th[uụ]y\s{1,2}[đd]i[eể]n|sweden)(?![\p{L}\d])/iu, 'Sweden'],
  [/(?<![\p{L}\d])(?:austria|áo)(?![\p{L}\d])/iu, 'Austria'],
  [/(?<![\p{L}\d])indonesia(?![\p{L}\d])/iu, 'Indonesia'],
  [/(?<![\p{L}\d])(?:[aấ]n\s{1,2}[đd][oộ]|india)(?![\p{L}\d])/iu, 'India'],
  [/(?<![\p{L}\d])(?:na\s{1,2}uy|norway)(?![\p{L}\d])/iu, 'Norway'],
  [/(?<![\p{L}\d])(?:russia|nga)(?![\p{L}\d])/iu, 'Russia'],
  [
    /(?<![\p{L}\d])(?:c[oộ]ng\s{1,2}h[oò]a\s{1,2}s[eé]c|czech\s{1,2}republic|czechia|s[eé]c)(?![\p{L}\d])/iu,
    'Czechia',
  ],
];

// Exclude short Vietnamese false-positive phrases when checking a segment with extra words.
const ORIGIN_FALSE_CONTEXT_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'South Korea',
    /(?<![\p{L}\d])(?:north\s{1,2}korea|dprk|b[aắ]c\s{1,2}h[aà]n|tri[eề]u\s{1,2}ti[eê]n)(?![\p{L}\d])/iu,
  ],
  [
    'France',
    /(?<![\p{L}\d])(?:bi[eệ]n|gi[aả]i|ph[uư][oơ]ng|li[eệ]u|lu[aậ]t)\s{1,2}ph[aá]p(?![\p{L}\d])/iu,
  ],
  ['USA', /(?<![\p{L}\d])m[ỹĩ]\s{1,2}ph[aẩ]m(?![\p{L}\d])/iu],
  ['Germany', /(?<![\p{L}\d])(?:th[uủ]|[đd][aạ]o)\s{1,2}đ[uứ]c(?![\p{L}\d])/iu],
  ['Austria', /(?<![\p{L}\d])(?:qu[aầ]n\s{1,2}áo|áo\s{1,2}(?:s[oơ]|kho[aá]c|thun))(?![\p{L}\d])/iu],
  ['UK', /(?<![\p{L}\d])ti[eế]ng\s{1,2}anh(?![\p{L}\d])/iu],
];

function matchCountriesInSegment(segment: string): Set<string> {
  const matched = new Set<string>();
  const cleaned = segment
    .replace(
      /^(?:xu[aấ]t\s{1,2}x[uứ]|made\s{1,2}in|s[aả]n\s{1,2}xu[aấ]t\s{1,2}t[aạ]i)\s{0,2}[:=-]?\s{0,2}/iu,
      ''
    )
    .trim();
  if (!cleaned) return matched;

  const exactLower = cleaned.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ORIGIN_ISO_CODES, exactLower)) {
    matched.add(ORIGIN_ISO_CODES[exactLower]!);
    return matched;
  }

  for (const [pattern, country] of MARKETPLACE_ORIGIN_COUNTRY_RULES) {
    if (!pattern.test(cleaned)) continue;
    const falseRe = ORIGIN_FALSE_CONTEXT_RULES.find(([c]) => c === country)?.[1];
    if (falseRe && falseRe.test(cleaned)) continue;
    matched.add(country);
  }
  return matched;
}

/**
 * Parses a single canonical English country name from a marketplace origin attribute value
 * (`Việt Nam`, `Nhật Bản`, `Pháp`, `Úc`, ...). Rejects sentinels (`Nhiều nước`, `Tùy lô hàng`,
 * `Đang cập nhật`, `Khác`) and multi-country values (`Anh, Việt Nam`, `Pháp / Đức`).
 */
export function originCountryFromMarketplaceValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = cleanText(value, 120);
  if (!text) return undefined;
  if (isGenericSentinel(foldDiacritics(text)) || ORIGIN_SENTINEL_RE.test(text)) {
    return undefined;
  }

  const rawSegments = text
    .split(ORIGIN_SPLIT_RE)
    .map(part => part.trim())
    .filter(part => part.length > 0);
  if (rawSegments.length === 0) return undefined;

  const countries = new Set<string>();
  for (const seg of rawSegments) {
    if (ORIGIN_SENTINEL_RE.test(seg) || isGenericSentinel(foldDiacritics(seg))) {
      return undefined;
    }
    const segMatches = matchCountriesInSegment(seg);
    if (segMatches.size === 0) {
      // Fail closed when a multi-part origin lists an unrecognized second country/region.
      return undefined;
    }
    for (const c of segMatches) {
      countries.add(c);
      if (countries.size > 1) return undefined;
    }
  }

  if (countries.size !== 1) return undefined;
  return [...countries][0];
}

const ORIGIN_ATTR_NAMES: ReadonlySet<string> = new Set([
  'xuat xu (made in)',
  'xuat xu',
  'nuoc san xuat',
  'noi san xuat',
  'made in',
  'quoc gia san xuat',
]);

function isOriginAttributeName(foldedName: string): boolean {
  if (/(?:thuong\s{0,2}hieu|brand)/i.test(foldedName)) return false;
  return ORIGIN_ATTR_NAMES.has(foldedName);
}

// ---------------------------------------------------------------------------
// Category 1: air-conditioners
// ---------------------------------------------------------------------------

const AC_TYPE_ATTR_NAMES: ReadonlySet<string> = new Set([
  'loai may',
  'loai dieu hoa',
  'loai may lanh',
  'chieu lam lanh',
  'loai may lanh / dieu hoa',
  'loai dieu hoa / may lanh',
  'cong suat suoi am',
]);

const AC_INVERTER_ATTR_NAMES: ReadonlySet<string> = new Set([
  'loai inverter',
  'cong nghe inverter',
  'inverter',
  'cong nghe tiet kiem dien',
  'dieu hoa inverter',
  'may lanh inverter',
]);

const AC_COOLING_CAP_ATTR_NAMES: ReadonlySet<string> = new Set([
  'cong suat lam lanh',
  'cong suat',
]);

function hasPositiveAcHeatingCapacity(foldedValue: string): boolean {
  for (const m of foldedValue.matchAll(
    /(?<![a-z0-9.])(\d{1,3}(?:[.,]\d{3})+|\d{4,6})\s{0,2}btu(?:\/h)?(?![a-z0-9])/gi
  )) {
    const btu = Number.parseInt(m[1]!.replace(/[.,]/g, ''), 10);
    if (Number.isInteger(btu) && btu >= 3000 && btu <= 100_000) return true;
  }
  for (const m of foldedValue.matchAll(
    /(?<![a-z0-9.])(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}(?:hp|ngua)(?![a-z0-9])/gi
  )) {
    if (parseBoundedNumber(m[1], 0.5, 10) !== undefined) return true;
  }
  for (const m of foldedValue.matchAll(
    /(?<![a-z0-9.])(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}kw(?![a-z0-9])/gi
  )) {
    if (parseBoundedNumber(m[1], 0.5, 30) !== undefined) return true;
  }
  return false;
}

function extractAirConditionerAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (AC_TYPE_ATTR_NAMES.has(attr.foldedName)) {
      if (!isGenericSentinel(attr.foldedValue)) {
        const hasNoHeating =
          /(?<![a-z0-9])khong(?:\s{1,2}(?:co|ho\s{1,2}tro|trang\s{1,2}bi))?(?:\s{1,2}chuc\s{1,2}nang)?\s{1,2}suoi(?:\s{1,2}am)?(?![a-z0-9])/i.test(
            attr.foldedValue
          );
        const hasOneWay =
          hasNoHeating ||
          /(?<![a-z0-9])(?:(?:1|mot)[\s-]{0,2}(?:chieu|way)|chi\s{1,2}lam\s{1,2}lanh)(?![a-z0-9])/i.test(
            attr.foldedValue
          );
        const hasTwoWay =
          /(?<![a-z0-9])(?:(?:2|hai)[\s-]{0,2}(?:chieu|way)|nong[\s&-]{0,3}lanh|lam\s{1,2}lanh\s{0,2}(?:&|va|\+|\/)\s{0,2}suoi|chieu\s{1,2}suoi|(?<!khong\s)co\s{1,2}suoi)(?![a-z0-9])/i.test(
            attr.foldedValue
          ) ||
          (attr.foldedName === 'cong suat suoi am' &&
            hasPositiveAcHeatingCapacity(attr.foldedValue));
        if (hasOneWay && !hasTwoWay) {
          acc.record('two_way', false);
        } else if (hasTwoWay && !hasOneWay) {
          acc.record('two_way', true);
        }
        const inv = parseInverterValue(attr.foldedValue, false);
        if (inv !== undefined) {
          acc.record('inverter', inv);
        }
      }
      continue;
    }

    if (AC_INVERTER_ATTR_NAMES.has(attr.foldedName)) {
      const allowBare = attr.foldedName.includes('inverter');
      const inv = parseInverterValue(attr.foldedValue, allowBare);
      if (inv !== undefined) {
        acc.record('inverter', inv);
      }
      continue;
    }

    if (AC_COOLING_CAP_ATTR_NAMES.has(attr.foldedName)) {
      if (isGenericSentinel(attr.foldedValue)) continue;
      const val = attr.foldedValue;

      const isHpBucket =
        /(?:<=|>=|<|>|(?<![a-z0-9])(?:duoi|tren|hon|tu)(?![a-z0-9]))\s{0,2}\d{1,2}(?:[.,]\d{1,2})?\s{0,2}(?:hp|ngua)(?![a-z0-9])/i.test(
          val
        ) ||
        /(?<![a-z0-9.])\d{1,2}(?:[.,]\d{1,2})?\s{0,2}[-\u2013~]\s{0,2}\d{1,2}(?:[.,]\d{1,2})?\s{0,2}(?:hp|ngua)(?![a-z0-9])/i.test(
          val
        );
      if (!isHpBucket) {
        const hpValues = new Set<number>();
        for (const m of val.matchAll(
          /(?<![a-z0-9.])(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}(?:hp|ngua)(?![a-z0-9])/gi
        )) {
          const hp = parseBoundedNumber(m[1], 0.5, 10);
          if (hp !== undefined) hpValues.add(hp);
        }
        if (hpValues.size === 1) {
          acc.record('hp_rating', [...hpValues][0]!);
        }
      }

      const isBtuBucket =
        /(?:<=|>=|<|>|(?<![a-z0-9])(?:duoi|tren|hon|tu)(?![a-z0-9]))\s{0,2}(?:\d{1,3}(?:[.,]\d{3})+|\d{4,6})\s{0,2}btu(?![a-z0-9])/i.test(
          val
        ) ||
        /(?<![a-z0-9.])(?:\d{1,3}(?:[.,]\d{3})+|\d{4,6})\s{0,2}[-\u2013~]\s{0,2}(?:\d{1,3}(?:[.,]\d{3})+|\d{4,6})\s{0,2}btu(?![a-z0-9])/i.test(
          val
        );
      if (!isBtuBucket) {
        const btuValues = new Set<number>();
        for (const m of val.matchAll(
          /(?<![a-z0-9.])(\d{1,3}(?:[.,]\d{3})+|\d{4,6})\s{0,2}btu(?:\/h)?(?![a-z0-9])/gi
        )) {
          const btu = Number.parseInt(m[1]!.replace(/[.,]/g, ''), 10);
          if (Number.isInteger(btu) && btu >= 3000 && btu <= 100_000) {
            btuValues.add(btu);
          }
        }
        if (btuValues.size === 1) {
          acc.record('capacity_btu', [...btuValues][0]!);
        }
      }
    }
  }
  return acc.finalizeDetailed();
}

// ---------------------------------------------------------------------------
// Category 2: refrigerators
// ---------------------------------------------------------------------------

const FRIDGE_STYLE_ATTR_NAMES: ReadonlySet<string> = new Set([
  'kieu tu',
  'kieu tu lanh',
  'loai tu',
  'loai tu lanh',
  'loai san pham',
]);

const FRIDGE_INVERTER_ATTR_NAMES: ReadonlySet<string> = new Set([
  'cong nghe tiet kiem dien',
  'tu lanh inverter - tiet kiem dien',
  'tu lanh inverter tiet kiem dien',
  'cong nghe inverter',
  'loai inverter',
  'inverter',
]);

const FRIDGE_USABLE_CAP_ATTR_NAMES: ReadonlySet<string> = new Set([
  'dung tich su dung',
  'tong dung tich su dung',
  'dung tich thuc',
]);

const FRIDGE_TOTAL_CAP_ATTR_NAMES: ReadonlySet<string> = new Set([
  'dung tich tong',
  'tong dung tich',
  'dung tich',
]);

function parseFridgeDoorStyle(foldedVal: string): string | undefined {
  if (isGenericSentinel(foldedVal)) return undefined;
  const hits = new Set<string>();
  const isSideBySide = /(?<![a-z0-9])side[\s-]{0,2}by[\s-]{0,2}side(?![a-z0-9])/i.test(foldedVal);
  const isFrench = /(?<![a-z0-9])(?:french[\s-]{0,2}door|cua\s{1,2}phap)(?![a-z0-9])/i.test(
    foldedVal
  );
  const isMultiExplicit =
    /(?<![a-z0-9])(?:multi[\s-]{0,2}door|multidoor|nhieu\s{1,2}cua)(?![a-z0-9])/i.test(foldedVal);
  const isMultiDoorCount = /(?<![a-z0-9])[456]\s{1,2}(?:canh|cua)(?![a-z0-9])/i.test(foldedVal);
  const isBottom =
    /(?<![a-z0-9])(?:bottom[\s-]{0,2}freezer|ngan\s{1,2}da\s{1,2}(?:phia\s{1,2})?duoi)(?![a-z0-9])/i.test(
      foldedVal
    );
  const isTop =
    /(?<![a-z0-9])(?:top[\s-]{0,2}freezer|ngan\s{1,2}da\s{1,2}(?:phia\s{1,2})?tren)(?![a-z0-9])/i.test(
      foldedVal
    );
  const isMini = /(?<![a-z0-9])mini(?![a-z0-9])/i.test(foldedVal);

  if (isSideBySide) hits.add('side_by_side');
  if (isFrench) hits.add('french_door');
  if (isMultiExplicit || (isMultiDoorCount && !isFrench)) hits.add('multi_door');
  if (isBottom) hits.add('bottom_freezer');
  if (isTop) hits.add('top_freezer');
  if (isMini) hits.add('mini');

  if (hits.size !== 1) return undefined;
  return [...hits][0];
}

function parseFridgeCapacityLiters(foldedVal: string): number | undefined {
  if (isGenericSentinel(foldedVal)) return undefined;
  if (COMPARATOR_PREFIX_RE.test(foldedVal)) return undefined;
  if (/(?<![a-z0-9.])\d{2,4}(?:[.,]\d{1,2})?\s{0,2}[-\u2013~]\s{0,2}\d{2,4}/i.test(foldedVal)) {
    return undefined;
  }
  if (/(?<![a-z0-9])(?:ml|cm|mm|kg|g|w|kw|kwh|hz|v|db)(?![a-z0-9])/i.test(foldedVal)) {
    return undefined;
  }

  const found = new Set<number>();
  for (const m of foldedVal.matchAll(
    /(?<![a-z0-9.])(\d{2,4}(?:[.,]\d{1,2})?)\s{0,2}(?:lit|liters?|litres?|l)(?![a-z0-9])/gi
  )) {
    const num = parseBoundedNumber(m[1], 20, 1500);
    if (num !== undefined) found.add(num);
  }
  if (found.size === 1) return [...found][0];
  if (found.size > 1) return undefined;

  const bareMatch = foldedVal.match(/^(\d{2,4}(?:[.,]\d{1,2})?)$/);
  if (bareMatch?.[1]) {
    return parseBoundedNumber(bareMatch[1], 20, 1500);
  }
  return undefined;
}

function extractRefrigeratorAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (FRIDGE_STYLE_ATTR_NAMES.has(attr.foldedName)) {
      const style = parseFridgeDoorStyle(attr.foldedValue);
      if (style) acc.record('door_style', style);
      continue;
    }

    if (FRIDGE_INVERTER_ATTR_NAMES.has(attr.foldedName)) {
      const allowBare = attr.foldedName.includes('inverter');
      const inv = parseInverterValue(attr.foldedValue, allowBare);
      if (inv !== undefined) acc.record('inverter', inv);
      continue;
    }

    if (FRIDGE_USABLE_CAP_ATTR_NAMES.has(attr.foldedName)) {
      const cap = parseFridgeCapacityLiters(attr.foldedValue);
      if (cap !== undefined) acc.record('capacity_liters', cap, 2);
      continue;
    }

    if (FRIDGE_TOTAL_CAP_ATTR_NAMES.has(attr.foldedName)) {
      const cap = parseFridgeCapacityLiters(attr.foldedValue);
      if (cap !== undefined) acc.record('capacity_liters', cap, 1);
    }
  }
  return acc.finalizeDetailed();
}

// ---------------------------------------------------------------------------
// Category 3: washing-machines
// ---------------------------------------------------------------------------

const WASHER_DRUM_ATTR_NAMES: ReadonlySet<string> = new Set([
  'long giat',
  'loai may giat',
  'kieu may giat',
  'kieu long giat',
  'loai long giat',
  'loai may',
]);

const WASHER_INVERTER_ATTR_NAMES: ReadonlySet<string> = new Set([
  'loai inverter',
  'cong nghe inverter',
  'cong nghe tiet kiem dien',
  'inverter',
  'may giat inverter',
]);

const WASHER_CAP_ATTR_NAMES: ReadonlySet<string> = new Set([
  'khoi luong giat',
  'khoi luong giat toi da',
]);

function parseWasherCapacityKg(foldedVal: string): number | undefined {
  if (isGenericSentinel(foldedVal)) return undefined;
  if (COMPARATOR_PREFIX_RE.test(foldedVal)) return undefined;
  if (
    /(?<![a-z0-9.])\d{1,2}(?:[.,]\d{1,2})?\s{0,2}[-\u2013~]\s{0,2}\d{1,2}(?:[.,]\d{1,2})?\s{0,2}kg(?![a-z0-9])/i.test(
      foldedVal
    )
  ) {
    return undefined;
  }
  if (/(?<![a-z0-9])(?:gr|gram|grams|g|ml|cm|mm|w|kw|rpm|vong)(?![a-z0-9])/i.test(foldedVal)) {
    return undefined;
  }

  // Handle combined wash/dry strings like "Giặt 10 kg - Sấy 6 kg" cleanly.
  const washLabeled = foldedVal.match(
    /(?<![a-z0-9])giat\s{0,2}[:=-]?\s{0,2}(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}kg(?![a-z0-9])/i
  );
  if (washLabeled?.[1]) {
    return parseBoundedNumber(washLabeled[1], 1, 30);
  }

  const kgValues = new Set<number>();
  for (const m of foldedVal.matchAll(
    /(?<![a-z0-9.])(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}(?:\/\s{0,2}\d{1,2}(?:[.,]\d{1,2})?\s{0,2})?kg(?![a-z0-9])/gi
  )) {
    const start = m.index ?? 0;
    const prefix = foldedVal.slice(Math.max(0, start - 12), start);
    if (/(?<![a-z0-9])say\s{0,2}[:=-]?\s{0,2}$/i.test(prefix)) continue;
    const kg = parseBoundedNumber(m[1], 1, 30);
    if (kg !== undefined) kgValues.add(kg);
  }
  if (kgValues.size === 1) return [...kgValues][0];
  if (kgValues.size > 1) return undefined;

  const bareMatch = foldedVal.match(/^(\d{1,2}(?:[.,]\d{1,2})?)$/);
  if (bareMatch?.[1]) {
    return parseBoundedNumber(bareMatch[1], 1, 30);
  }
  return undefined;
}

function extractWashingMachineAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (WASHER_DRUM_ATTR_NAMES.has(attr.foldedName)) {
      if (isGenericSentinel(attr.foldedValue)) continue;
      // Only match explicit orientation/type words; drum materials ("Thép không gỉ", "inox",
      // "kim cương") match none of these and are safely ignored.
      const hasFront =
        /(?<![a-z0-9])(?:cua\s{1,2}truoc|cua\s{1,2}ngang|long\s{1,2}ngang|front[\s-]{0,2}load)(?![a-z0-9])/i.test(
          attr.foldedValue
        );
      const hasTop =
        /(?<![a-z0-9])(?:cua\s{1,2}tren|long\s{1,2}dung|top[\s-]{0,2}load)(?![a-z0-9])/i.test(
          attr.foldedValue
        );
      const hasMini = /(?<![a-z0-9])mini(?![a-z0-9])/i.test(attr.foldedValue);
      const hasWasherDryer =
        /(?<![a-z0-9])(?:may\s{1,2}giat\s{1,2}say|giat\s{1,2}say|washer[\s-]{0,2}dryer)(?![a-z0-9])/i.test(
          attr.foldedValue
        );
      const primaryCount = [hasFront, hasTop, hasMini].filter(Boolean).length;
      if (primaryCount === 1) {
        acc.record('drum_type', hasFront ? 'front_load' : hasTop ? 'top_load' : 'mini', 2);
      } else if (primaryCount === 0 && hasWasherDryer) {
        acc.record('drum_type', 'washer_dryer', 1);
      }
      continue;
    }

    if (WASHER_INVERTER_ATTR_NAMES.has(attr.foldedName)) {
      const allowBare = attr.foldedName.includes('inverter');
      const inv = parseInverterValue(attr.foldedValue, allowBare);
      if (inv !== undefined) acc.record('inverter', inv);
      continue;
    }

    if (WASHER_CAP_ATTR_NAMES.has(attr.foldedName)) {
      const kg = parseWasherCapacityKg(attr.foldedValue);
      if (kg !== undefined) acc.record('capacity_kg', kg);
    }
  }
  return acc.finalizeDetailed();
}

// ---------------------------------------------------------------------------
// Category 4: air-purifiers
// ---------------------------------------------------------------------------

const PURIFIER_CADR_ATTR_NAMES: ReadonlySet<string> = new Set([
  'luu luong gio',
  'luu luong gio cao nhat',
  'luu luong gio toi da',
  'luu luong khong khi',
  'luu luong khi',
  'luong gio thoi ra',
  'cadr',
  'chi so cadr',
  'cong suat loc',
]);

const PURIFIER_AREA_ATTR_NAMES: ReadonlySet<string> = new Set([
  'pham vi su dung',
  'pham vi loc hieu qua',
  'dien tich phong su dung',
  'dien tich su dung',
  'dien tich phong',
  'pham vi loc',
  'dien tich loc hieu qua',
  'cong suat loc khi',
]);

const PURIFIER_SENSOR_ATTR_NAMES: ReadonlySet<string> = new Set([
  'cam bien',
  'loai cam bien',
  'cam bien bui',
]);

const CADR_INCOMPATIBLE_UNIT_RE =
  /(?<![a-z])(?:cfm|ft\s{0,2}[3³]\s{0,2}\/\s{0,2}m(?:in)?|m\s{0,2}[3³]\s{0,2}\/\s{0,2}(?:phut|min|m|s|sec)|l\s{0,2}\/\s{0,2}(?:phut|min|s|h)|m\s{0,2}\/\s{0,2}s|(?:w|kw|db|dba|hz|v|kg|g|ml|mm|cm|m\s{0,2}[2²])(?![a-z0-9]))(?![a-z0-9])/i;

const AREA_INCOMPATIBLE_UNIT_RE =
  /(?<![a-z])(?:cm|mm|w|kw|db|dba|m\s{0,2}[3³]|l|ml|kg|g|hz|v|inch|cfm)(?![a-z0-9])/i;

const CADR_EXPLICIT_UNIT_RE =
  /(?:m\s{0,2}[3³]\s{0,2}\/\s{0,2}(?:hrs?|h|gio)(?![a-z0-9])|(?<![a-z0-9])cadr(?![a-z0-9]))/i;

const PURIFIER_AIRFLOW_LABEL_RE =
  /(?<![a-z0-9])(?:luu\s{1,2}luong\s{1,2}(?:khong\s{1,2})?(?:khi|gio)|luong\s{1,2}gio(?:\s{1,2}thoi\s{1,2}ra)?|chi\s{1,2}so\s{1,2}cadr|cadr)(?![a-z0-9])/i;

const PURIFIER_NON_AIRFLOW_CLAUSE_RE =
  /(?<![a-z0-9])(?:cong\s{1,2}suat(?!\s{1,2}loc)|dien\s{1,2}nang\s{1,2}tieu\s{1,2}thu|do\s{1,2}on|dien\s{1,2}tich|pham\s{1,2}vi|kich\s{1,2}thuoc|trong\s{1,2}luong|khoi\s{1,2}luong|dien\s{1,2}ap|nguon\s{1,2}dien)(?![a-z0-9])/i;

const PURIFIER_M3H_UNIT_RE = /m\s{0,2}[3³]\s{0,2}\/\s{0,2}(?:hrs?|h|gio)(?![a-z0-9])/i;

function isolatePurifierAirflowClause(foldedVal: string): string {
  const startMatch = PURIFIER_AIRFLOW_LABEL_RE.exec(foldedVal);
  if (startMatch) {
    const afterLabel = foldedVal.slice(startMatch.index);
    const stopOffset = afterLabel
      .slice(startMatch[0].length)
      .search(PURIFIER_NON_AIRFLOW_CLAUSE_RE);
    const candidate =
      stopOffset >= 0
        ? afterLabel.slice(0, startMatch[0].length + stopOffset).trim()
        : afterLabel.trim();
    if (PURIFIER_M3H_UNIT_RE.test(candidate)) {
      return candidate;
    }
    return foldedVal;
  }

  const stopOffset = foldedVal.search(PURIFIER_NON_AIRFLOW_CLAUSE_RE);
  if (stopOffset > 0) {
    const candidate = foldedVal.slice(0, stopOffset).trim();
    if (PURIFIER_M3H_UNIT_RE.test(candidate)) {
      return candidate;
    }
  }
  return foldedVal;
}

function parsePurifierCadrM3h(
  foldedVal: string,
  requireExplicitUnit = false
): number | undefined {
  if (isGenericSentinel(foldedVal)) return undefined;
  const target = isolatePurifierAirflowClause(foldedVal);
  if (CADR_INCOMPATIBLE_UNIT_RE.test(target)) return undefined;
  if (requireExplicitUnit && !CADR_EXPLICIT_UNIT_RE.test(target)) return undefined;

  // Strip valid m3/h unit expressions and PM labels before checking for unknown slash-units
  // and extracting multi-speed numbers like "180/120/60" or "Cao 240 - Thấp 60 m³/h".
  const stripped = target
    .replace(/m\s{0,2}[3³]\s{0,2}\/\s{0,2}(?:hrs?|h|gio)(?![a-z0-9])/gi, ' ')
    .replace(/(?<![a-z0-9])pm\s{0,2}(?:2[.,]5|10|1[.,]0)(?![a-z0-9])/gi, ' ');

  // Reject any remaining unknown slash-rate units (e.g. "foo/min", "ft3/h") while allowing
  // Vietnamese multi-speed labels like "(Cao/Trung Bình/Thấp)".
  if (/[a-z0-9³]\s{0,2}\/\s{0,2}(?:phut|mins?|sec|s|hrs?|h|gio)(?![a-z0-9])/i.test(stripped)) {
    return undefined;
  }

  let maxVal: number | undefined;
  for (const m of stripped.matchAll(/(?<![a-z0-9.])(\d{1,5}(?:[.,]\d{1,2})?)(?![a-z0-9.])/g)) {
    const n = Number.parseFloat(m[1]!.replace(',', '.'));
    if (!Number.isFinite(n) || n <= 0) continue;
    if (maxVal === undefined || n > maxVal) maxVal = n;
  }
  if (maxVal === undefined || maxVal < 20 || maxVal > 3000) return undefined;
  return maxVal;
}

function parsePurifierRoomAreaM2(
  foldedVal: string,
  allowBareNumber = true
): number | undefined {
  if (isGenericSentinel(foldedVal)) return undefined;
  if (AREA_INCOMPATIBLE_UNIT_RE.test(foldedVal)) return undefined;
  // Unbounded lower bounds ("Trên 50m²", "> 40m²") have no deterministic upper bound.
  if (/(?:>|(?<![a-z0-9])(?:tren|tu\s{1,2}\d{1,3}(?:[.,]\d{1,2})?\s{0,2}m\s{0,2}[2²]?\s{1,2}tro\s{1,2}len)(?![a-z0-9]))/i.test(foldedVal)) {
    return undefined;
  }

  let maxArea: number | undefined;
  for (const m of foldedVal.matchAll(
    /(?<![a-z0-9.])(?:\d{1,3}(?:[.,]\d{1,2})?\s{0,2}(?:[-\u2013~]|den|to)\s{0,2})?(\d{1,3}(?:[.,]\d{1,2})?)\s{0,2}m\s{0,2}[2²](?![a-z0-9])/gi
  )) {
    const n = parseBoundedNumber(m[1], 5, 300);
    if (n !== undefined && (maxArea === undefined || n > maxArea)) {
      maxArea = n;
    }
  }
  if (maxArea !== undefined) return maxArea;

  if (!allowBareNumber) return undefined;

  // Bare number or bare range without trailing unit (e.g. "20 - 30", "Dưới 42", "35").
  const bareRange = foldedVal.match(
    /^(?:(?:duoi|toi\s{1,2}da|<=?)\s{0,2})?(?:(?:tu\s{1,2})?\d{1,3}(?:[.,]\d{1,2})?\s{0,2}(?:[-\u2013~]|den|to)\s{0,2})?(\d{1,3}(?:[.,]\d{1,2})?)$/i
  );
  if (bareRange?.[1]) {
    return parseBoundedNumber(bareRange[1], 5, 300);
  }
  return undefined;
}

function extractAirPurifierAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (PURIFIER_CADR_ATTR_NAMES.has(attr.foldedName)) {
      const requireExplicitUnit = attr.foldedName === 'cong suat loc';
      const cadr = parsePurifierCadrM3h(attr.foldedValue, requireExplicitUnit);
      if (cadr !== undefined) acc.record('cadr_m3h', cadr);
      continue;
    }

    if (PURIFIER_AREA_ATTR_NAMES.has(attr.foldedName)) {
      const allowBareNumber = attr.foldedName !== 'cong suat loc khi';
      const area = parsePurifierRoomAreaM2(attr.foldedValue, allowBareNumber);
      if (area !== undefined) acc.record('room_area_m2', area);
      continue;
    }

    if (PURIFIER_SENSOR_ATTR_NAMES.has(attr.foldedName)) {
      if (isGenericSentinel(attr.foldedValue)) continue;
      // Strictly PM2.5 / bụi mịn only - NEVER emit `sensor_format` on air purifiers.
      const negatedPm25 =
        /(?<![a-z0-9])(?:khong(?:\s{1,2}(?:co|trang\s{1,2}bi|ho\s{1,2}tro))?|no|without)\s{1,2}(?:cam\s{1,2}bien\s{1,2})?(?:pm\s{0,2}2[.,]5|bui\s{1,2}min)(?![a-z0-9])/i.test(
          attr.foldedValue
        );
      if (
        !negatedPm25 &&
        /(?<![a-z0-9])(?:pm\s{0,2}2[.,]5|bui\s{1,2}min)(?![a-z0-9])/i.test(attr.foldedValue)
      ) {
        acc.record('has_pm25_sensor', true);
      }
    }
  }
  return acc.finalizeDetailed();
}

// ---------------------------------------------------------------------------
// Category 5: cameras
// ---------------------------------------------------------------------------

const CAMERA_SENSOR_ATTR_NAMES: ReadonlySet<string> = new Set([
  'cam bien',
  'loai cam bien',
  'kich thuoc cam bien',
  'cam bien hinh anh',
]);

// Explicit still-photo / sensor resolution attributes ONLY - never video or generic `Độ phân giải`.
const CAMERA_STILL_RES_ATTR_NAMES: ReadonlySet<string> = new Set([
  'do phan giai anh toi da',
  'do phan giai toi da',
  'do phan giai anh',
  'diem anh hieu dung',
  'so diem anh hieu dung',
  'do phan giai cam bien',
]);

const CAMERA_SENSOR_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![a-z0-9])(?:medium\s{1,2}format|(?:43\.8\s{0,2}[x×]\s{0,2}32\.9|44\s{0,2}[x×]\s{0,2}33)(?:\s{0,2}mm)?)(?![a-z0-9])/i,
    'medium_format',
  ],
  [
    /(?<![a-z0-9])(?:full[\s-]{0,2}frame|(?<!super\s{1,2})35\s{0,2}mm|(?:35\.9\s{0,2}[x×]\s{0,2}24|36\s{0,2}[x×]\s{0,2}24|35\.6\s{0,2}[x×]\s{0,2}23\.8)(?:\s{0,2}mm)?)(?![a-z0-9])/i,
    'full_frame',
  ],
  [
    /(?<![a-z0-9])(?:aps[\s-]{0,2}c|crop|super\s{1,2}35(?:\s{0,2}mm)?|(?:23\.5\s{0,2}[x×]\s{0,2}15\.6|22\.3\s{0,2}[x×]\s{0,2}14\.9)(?:\s{0,2}mm)?)(?![a-z0-9])/i,
    'aps_c',
  ],
  [
    /(?<![a-z0-9])(?:micro\s{1,2}four\s{1,2}thirds|four\s{1,2}thirds|m4\/3|mft|4\/3[\s-]{0,2}(?:inch|type|cmos|live\s{1,2}mos|"))(?![a-z0-9])/i,
    'micro_four_thirds',
  ],
  [
    /(?<![a-z0-9./])1\/1[.,]1(?:[\s-]{0,2}(?:inch(?:es)?|in(?![a-z0-9])|type|"))?(?![a-z0-9./]|,\d)/i,
    '1_1_1_inch',
  ],
  [
    /(?<![a-z0-9./])1\/1[.,]28(?:[\s-]{0,2}(?:inch(?:es)?|in(?![a-z0-9])|type|"))?(?![a-z0-9./]|,\d)/i,
    '1_1_28_inch',
  ],
  [
    /(?<![a-z0-9./])1\/1[.,]3(?:[\s-]{0,2}(?:inch(?:es)?|in(?![a-z0-9])|type|"))?(?![a-z0-9./]|,\d)/i,
    '1_1_3_inch',
  ],
  [
    /(?<![a-z0-9./])1\/1[.,]7(?:[\s-]{0,2}(?:inch(?:es)?|in(?![a-z0-9])|type|"))?(?![a-z0-9./]|,\d)/i,
    '1_1_7_inch',
  ],
  [
    /(?<![a-z0-9./])1\/1[.,]9(?:[\s-]{0,2}(?:inch(?:es)?|in(?![a-z0-9])|type|"))?(?![a-z0-9./]|,\d)/i,
    '1_1_9_inch',
  ],
  [
    /(?<![a-z0-9./])1\/2[.,]3(?:[\s-]{0,2}(?:inch(?:es)?|in(?![a-z0-9])|type|"))?(?![a-z0-9./]|,\d)/i,
    '1_2_3_inch',
  ],
  [
    /(?<![a-z0-9./])1\/2(?:[.,]0)?(?:[\s-]{0,2}(?:inch(?:es)?|in(?![a-z0-9])|type|"))?(?![a-z0-9./]|,\d)/i,
    '1_2_inch',
  ],
  [/(?<![a-z0-9./])1(?:\.0)?[\s-]{0,2}(?:inch(?:es)?|type|")(?!\d)/i, '1_inch'],
];

function parseCameraSensorFormat(foldedVal: string): string | undefined {
  if (isGenericSentinel(foldedVal)) return undefined;
  const matched = new Set<string>();
  for (const [pattern, format] of CAMERA_SENSOR_RULES) {
    if (pattern.test(foldedVal)) matched.add(format);
  }
  if (matched.size !== 1) return undefined;
  return [...matched][0];
}

function parseExplicitCameraMegapixels(foldedVal: string): {
  readonly value?: number;
  readonly sawAny: boolean;
} {
  const hits = new Set<number>();
  let sawAny = false;
  for (const m of foldedVal.matchAll(
    /(?<![a-z0-9.])(\d{1,3}(?:[.,]\d{1,2})?)\s{0,2}(?:mp|mpx|megapixels?|trieu\s{1,2}diem\s{1,2}anh)(?![a-z0-9])/gi
  )) {
    sawAny = true;
    const mp = parseBoundedNumber(m[1], 1, 400);
    if (mp !== undefined) hits.add(mp);
  }
  return { value: hits.size === 1 ? [...hits][0] : undefined, sawAny };
}

function deriveCameraMegapixelsFromDimensions(foldedVal: string): number | undefined {
  if (/(?<![a-z0-9])(?:video|quay\s{1,2}phim|fps|4k|8k|1080p|720p)(?![a-z0-9])/i.test(foldedVal)) {
    return undefined;
  }
  let maxMp: number | undefined;
  for (const m of foldedVal.matchAll(
    /(?<![a-z0-9.])(\d{4,5})\s{0,2}[x×*]\s{0,2}(\d{4,5})(?![a-z0-9.])(?!\s{0,2}(?:[x×*]\s{0,2}\d|mm|cm|m(?![a-z0-9])|inch))/gi
  )) {
    const w = Number.parseInt(m[1]!, 10);
    const h = Number.parseInt(m[2]!, 10);
    if (
      !Number.isInteger(w) ||
      !Number.isInteger(h) ||
      w < 1000 ||
      w > 30_000 ||
      h < 1000 ||
      h > 30_000
    ) {
      continue;
    }
    const mp = Math.round(((w * h) / 1_000_000) * 10) / 10;
    if (mp >= 2 && mp <= 200 && (maxMp === undefined || mp > maxMp)) {
      maxMp = mp;
    }
  }
  return maxMp;
}

function extractCameraAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (CAMERA_SENSOR_ATTR_NAMES.has(attr.foldedName)) {
      const format = parseCameraSensorFormat(attr.foldedValue);
      if (format) acc.record('sensor_format', format);
      const explicitMp = parseExplicitCameraMegapixels(attr.foldedValue);
      if (explicitMp.value !== undefined) {
        acc.record('megapixels', explicitMp.value, 2);
      }
      continue;
    }

    if (CAMERA_STILL_RES_ATTR_NAMES.has(attr.foldedName)) {
      if (isGenericSentinel(attr.foldedValue)) continue;
      const explicitMp = parseExplicitCameraMegapixels(attr.foldedValue);
      if (explicitMp.sawAny) {
        if (explicitMp.value !== undefined) {
          acc.record('megapixels', explicitMp.value, 2);
        }
        continue;
      }
      const derivedMp = deriveCameraMegapixelsFromDimensions(attr.foldedValue);
      if (derivedMp !== undefined) {
        acc.record('megapixels', derivedMp, 1);
      }
    }
  }
  return acc.finalizeDetailed();
}

// ---------------------------------------------------------------------------
// Category 6: tvs
// ---------------------------------------------------------------------------

const TV_SIZE_ATTR_NAMES: ReadonlySet<string> = new Set([
  'kich thuoc man hinh',
  'man hinh',
  'co man hinh',
]);

const TV_RES_ATTR_NAMES: ReadonlySet<string> = new Set([
  'do phan giai',
  'do phan giai man hinh',
]);

const TV_PANEL_ATTR_NAMES: ReadonlySet<string> = new Set([
  'loai man hinh',
  'cong nghe man hinh',
  'loai tivi',
  'loai tv',
  'tam nen',
  'cong nghe tam nen',
  'den nen (backlit)',
  'den nen',
]);

const TV_REFRESH_ATTR_NAMES: ReadonlySet<string> = new Set([
  'tan so quet',
  'tan so quet thuc',
  'tan so quet man hinh',
]);

const TV_RES_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![a-z0-9])(?:8k|4320p|7680\s{0,2}[x×]\s{0,2}4320)(?![a-z0-9])/i, '8K'],
  [/(?<![a-z0-9])(?:4k|uhd|ultra[\s-]{0,2}hd|2160p|3840\s{0,2}[x×]\s{0,2}2160)(?![a-z0-9])/i, '4K'],
  [/(?<![a-z0-9])(?:full[\s-]{0,2}hd|fhd|1080p|1920\s{0,2}[x×]\s{0,2}1080)(?![a-z0-9])/i, 'Full HD'],
  [
    /(?<![a-z0-9])(?:hd|720p|1366\s{0,2}[x×]\s{0,2}768|1280\s{0,2}[x×]\s{0,2}720)(?![a-z0-9])/i,
    'HD',
  ],
];

const TV_SPECIFIC_PANEL_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![a-z0-9])neo[\s-]{0,2}qled(?![a-z0-9])/gi, 'Neo QLED'],
  [/(?<![a-z0-9])(?:qd[\s-]{0,2})?mini[\s-]{0,2}led(?![a-z0-9])/gi, 'Mini LED'],
  [/(?<![a-z0-9])qd[\s-]{0,2}oled(?![a-z0-9])/gi, 'QD-OLED'],
  [/(?<![a-z0-9])oled(?![a-z0-9])/gi, 'OLED'],
  [/(?<![a-z0-9])qled(?![a-z0-9])/gi, 'QLED'],
  [/(?<![a-z0-9])qned(?![a-z0-9])/gi, 'QNED'],
  [/(?<![a-z0-9])nano[\s-]{0,2}cell(?![a-z0-9])/gi, 'NanoCell'],
  [/(?<![a-z0-9])crystal[\s-]{0,2}uhd(?![a-z0-9])/gi, 'Crystal UHD'],
];

const REFRESH_COMPARATOR_RE =
  /(?:<=|>=|<|>|(?<![a-z0-9])(?:duoi|tren|toi\s{1,2}thieu|tu\s{1,2}\d{1,4}|hon)(?![a-z0-9]))/i;

function parseScreenSizeInches(
  rawValue: string,
  foldedValue: string,
  allowBareNumber: boolean,
  min: number,
  max: number
): number | undefined {
  if (isGenericSentinel(foldedValue)) return undefined;
  if (COMPARATOR_PREFIX_RE.test(foldedValue)) return undefined;
  if (
    /(?<![a-z0-9.])\d{2,3}(?:[.,]\d)?\s{0,2}[-\u2013~]\s{0,2}\d{2,3}(?:[.,]\d)?\s{0,2}(?:inch(?:es)?|in(?![a-z0-9])|"|''|″)/i.test(
      rawValue
    )
  ) {
    return undefined;
  }

  const explicitHits = new Set<number>();
  for (const m of rawValue.matchAll(
    /(?<![\p{L}\d.])(\d{2,3}(?:[.,]\d)?)\s{0,2}(?:inch(?:es)?(?![\p{L}\d])|in(?![\p{L}\d])|"|''|″)/giu
  )) {
    const n = parseBoundedNumber(m[1], min, max);
    if (n !== undefined) explicitHits.add(n);
  }
  if (explicitHits.size === 1) return [...explicitHits][0];
  if (explicitHits.size > 1) return undefined;

  if (!allowBareNumber) return undefined;
  // Reject box dimensions or non-inch units when falling back to bare numbers.
  if (/(?:[x×]|(?<![a-z0-9])(?:cm|mm|m|px|hz|kg|g|w)(?![a-z0-9]))/i.test(foldedValue)) {
    return undefined;
  }
  const bareMatch = foldedValue.match(/^(\d{2,3}(?:[.,]\d)?)$/);
  if (bareMatch?.[1]) {
    return parseBoundedNumber(bareMatch[1], min, max);
  }
  return undefined;
}

/**
 * Parses a TV diagonal screen size (24..115 inches) from a master `key_specs.screen`
 * string such as `65"`, `55"`, or `65 inch` (DOS/Rate#4286). Requires an explicit
 * inch/quote marker so bare numbers or non-size labels are never mis-parsed.
 */
export function parseTvScreenSizeFromKeySpec(rawScreen: unknown): number | undefined {
  if (typeof rawScreen !== 'string') return undefined;
  const cleaned = rawScreen.replace(/\p{Cc}+/gu, ' ').trim();
  if (!cleaned || cleaned.length > 120) return undefined;
  return parseScreenSizeInches(cleaned, foldDiacritics(cleaned), false, 24, 115);
}

function parseRefreshRateHz(foldedVal: string, allowBareNumber: boolean): number | undefined {
  if (isGenericSentinel(foldedVal)) return undefined;
  if (REFRESH_COMPARATOR_RE.test(foldedVal)) return undefined;
  if (/(?<![a-z0-9])(?:khz|mhz|ghz|volt|v|w|kw)(?![a-z0-9])/i.test(foldedVal)) return undefined;

  // Strip AC mains 50/60Hz before matching panel refresh rates.
  const withoutAc = foldedVal.replace(/(?<![a-z0-9])50\s{0,2}[/-]\s{0,2}60\s{0,2}hz(?![a-z0-9])/gi, ' ');

  // Prefer explicit native/real refresh rate markers first, failing closed on conflicting native values.
  const nativeHits = new Set<number>();
  let sawNative = false;
  for (const m of withoutAc.matchAll(
    /(?<![a-z0-9])(?:thuc|native)\s{0,2}[:=-]?\s{0,2}(\d{2,3})\s{0,2}hz(?![a-z0-9])/gi
  )) {
    sawNative = true;
    const hz = Number.parseInt(m[1]!, 10);
    if (Number.isInteger(hz) && hz >= 50 && hz <= 600) {
      nativeHits.add(hz);
    }
  }
  if (sawNative) {
    return nativeHits.size === 1 ? [...nativeHits][0] : undefined;
  }

  // Reject range or slash dual-rate values like "60/120 Hz", "100/120Hz", or "120 - 144Hz".
  if (/(?<![a-z0-9.])\d{2,3}\s{0,2}[-\u2013~/]\s{0,2}\d{2,3}\s{0,2}hz(?![a-z0-9])/i.test(withoutAc)) {
    return undefined;
  }

  const hzValues = new Set<number>();
  for (const m of withoutAc.matchAll(/(?<![a-z0-9.])(\d{2,3})\s{0,2}hz(?![a-z0-9])/gi)) {
    const hz = Number.parseInt(m[1]!, 10);
    if (Number.isInteger(hz) && hz >= 50 && hz <= 600) {
      hzValues.add(hz);
    }
  }
  if (hzValues.size === 1) return [...hzValues][0];
  if (hzValues.size > 1) return undefined;

  if (!allowBareNumber) return undefined;
  const bareMatch = withoutAc.trim().match(/^(\d{2,3})$/);
  if (bareMatch?.[1]) {
    const hz = Number.parseInt(bareMatch[1], 10);
    if (Number.isInteger(hz) && hz >= 50 && hz <= 600) return hz;
  }
  return undefined;
}

function parseTvPanelTech(foldedVal: string): { value: string; priority: number } | undefined {
  if (isGenericSentinel(foldedVal)) return undefined;

  // Strip compound phrases before checking simpler tokens so "Neo QLED" does not collide with
  // "QLED", and "QD-OLED" does not collide with "OLED".
  let work = foldedVal;
  const specificHits = new Set<string>();
  for (const [pattern, label] of TV_SPECIFIC_PANEL_RULES) {
    pattern.lastIndex = 0;
    if (pattern.test(work)) {
      specificHits.add(label);
      pattern.lastIndex = 0;
      work = work.replace(pattern, ' ');
    }
  }
  if (specificHits.size > 1) return undefined;
  if (specificHits.size === 1) {
    return { value: [...specificHits][0]!, priority: 2 };
  }
  if (/(?<![a-z0-9])led(?![a-z0-9])/i.test(work)) {
    return { value: 'LED', priority: 1 };
  }
  return undefined;
}

function extractTvAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (TV_SIZE_ATTR_NAMES.has(attr.foldedName)) {
      const allowBare = attr.foldedName !== 'man hinh';
      const size = parseScreenSizeInches(attr.rawValue, attr.foldedValue, allowBare, 20, 120);
      if (size !== undefined) acc.record('screen_size_inch', size);
      continue;
    }

    if (TV_RES_ATTR_NAMES.has(attr.foldedName)) {
      if (isGenericSentinel(attr.foldedValue)) continue;
      for (const [pattern, label] of TV_RES_RULES) {
        if (pattern.test(attr.foldedValue)) {
          acc.record('resolution', label);
          break;
        }
      }
      continue;
    }

    if (TV_PANEL_ATTR_NAMES.has(attr.foldedName)) {
      const panel = parseTvPanelTech(attr.foldedValue);
      if (panel) acc.record('panel_tech', panel.value, panel.priority);
      continue;
    }

    if (TV_REFRESH_ATTR_NAMES.has(attr.foldedName)) {
      const hz = parseRefreshRateHz(attr.foldedValue, true);
      if (hz !== undefined) acc.record('refresh_rate_hz', hz);
    }
  }
  return acc.finalizeDetailed();
}

// ---------------------------------------------------------------------------
// Category 7: monitors
// ---------------------------------------------------------------------------

const MONITOR_SIZE_ATTR_NAMES: ReadonlySet<string> = new Set([
  'kich thuoc man hinh',
  'kich thuoc mac dinh',
  'kich thuoc',
  'co man hinh',
]);

const MONITOR_RES_ATTR_NAMES: ReadonlySet<string> = new Set([
  'do phan giai',
  'do phan giai man hinh',
  'do phan giai toi da',
]);

const MONITOR_REFRESH_ATTR_NAMES: ReadonlySet<string> = new Set([
  'tan so quet',
  'tan so',
  'tan so quet man',
  'tan so quet man hinh',
  'tan so quet toi da',
]);

const MONITOR_PANEL_ATTR_NAMES: ReadonlySet<string> = new Set([
  'tam nen',
  'cong nghe tam nen',
  'tam nen man hinh',
  'loai tam nen',
]);

const MONITOR_RES_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![a-z0-9])(?:8k|4320p|7680\s{0,2}[x×]\s{0,2}4320)(?![a-z0-9])/i, '8K'],
  [/(?<![a-z0-9])(?:wuhd|5k2k|5120\s{0,2}[x×]\s{0,2}2160)(?![a-z0-9])/i, 'WUHD'],
  [/(?<![a-z0-9])6k(?![a-z0-9])/i, '6K'],
  [/(?<![a-z0-9])(?:5k|5120\s{0,2}[x×]\s{0,2}2880)(?![a-z0-9])/i, '5K'],
  [/(?<![a-z0-9])(?:4k|uhd|ultra[\s-]{0,2}hd|2160p|3840\s{0,2}[x×]\s{0,2}2160)(?![a-z0-9])/i, '4K'],
  [/(?<![a-z0-9])(?:dqhd|dual[\s-]{0,2}qhd|5120\s{0,2}[x×]\s{0,2}1440)(?![a-z0-9])/i, 'DQHD'],
  [/(?<![a-z0-9])(?:uwqhd|3440\s{0,2}[x×]\s{0,2}1440)(?![a-z0-9])/i, 'UWQHD'],
  [/(?<![a-z0-9])wqhd(?![a-z0-9])/i, 'WQHD'],
  [/(?<![a-z0-9])(?:qhd|1440p|2560\s{0,2}[x×]\s{0,2}1440)(?![a-z0-9])/i, 'QHD'],
  [/(?<![a-z0-9])2k(?![a-z0-9])/i, '2K'],
  [/(?<![a-z0-9])(?:full[\s-]{0,2}hd|fhd|1080p|1920\s{0,2}[x×]\s{0,2}1080)(?![a-z0-9])/i, 'Full HD'],
  [
    /(?<![a-z0-9])(?:hd|720p|1366\s{0,2}[x×]\s{0,2}768|1280\s{0,2}[x×]\s{0,2}720)(?![a-z0-9])/i,
    'HD',
  ],
];

const MONITOR_PANEL_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])qd[\s-]{0,2}oled(?![\p{L}\d])/giu, 'QD-OLED'],
  [/(?<![\p{L}\d])w[\s-]{0,2}oled(?![\p{L}\d])/giu, 'WOLED'],
  [/(?<![\p{L}\d])(?:qd[\s-]{0,2})?mini[\s-]{0,2}led(?![\p{L}\d])/giu, 'Mini LED'],
  [/(?<![\p{L}\d])oled(?![\p{L}\d])/giu, 'OLED'],
  [/(?<![\p{L}\d])qled(?![\p{L}\d])/giu, 'QLED'],
  [/(?<![\p{L}\d])(?:ah[\s-]{0,2})?ips(?![\p{L}\d])/giu, 'IPS'],
  [/(?<![\p{L}\d])va(?![\p{L}\d])/giu, 'VA'],
  [/(?<![\p{L}\d])tn(?![\p{L}\d])/giu, 'TN'],
];

function parseMonitorPanelType(rawVal: string, foldedVal: string): string | undefined {
  if (isGenericSentinel(foldedVal)) return undefined;
  // Match against NFC rawValue so Vietnamese "và" ("and") never folds to "va" and matches VA.
  let work = rawVal;
  const hits = new Set<string>();
  for (const [pattern, label] of MONITOR_PANEL_RULES) {
    pattern.lastIndex = 0;
    if (pattern.test(work)) {
      hits.add(label);
      pattern.lastIndex = 0;
      work = work.replace(pattern, ' ');
    }
  }
  if (hits.size !== 1) return undefined;
  return [...hits][0];
}

function extractMonitorAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (MONITOR_SIZE_ATTR_NAMES.has(attr.foldedName)) {
      // Generic `Kích thước` must state explicit inches; box dimensions in cm/mm are rejected.
      const allowBare = attr.foldedName !== 'kich thuoc';
      const size = parseScreenSizeInches(attr.rawValue, attr.foldedValue, allowBare, 13, 57);
      if (size !== undefined) acc.record('size_inch', size);
      continue;
    }

    if (MONITOR_RES_ATTR_NAMES.has(attr.foldedName)) {
      if (isGenericSentinel(attr.foldedValue)) continue;
      for (const [pattern, label] of MONITOR_RES_RULES) {
        if (pattern.test(attr.foldedValue)) {
          acc.record('resolution', label);
          break;
        }
      }
      continue;
    }

    if (MONITOR_REFRESH_ATTR_NAMES.has(attr.foldedName)) {
      const allowBare = attr.foldedName !== 'tan so';
      const hz = parseRefreshRateHz(attr.foldedValue, allowBare);
      if (hz !== undefined) acc.record('refresh_rate_hz', hz);
      continue;
    }

    if (MONITOR_PANEL_ATTR_NAMES.has(attr.foldedName)) {
      const panel = parseMonitorPanelType(attr.rawValue, attr.foldedValue);
      if (panel) acc.record('panel_type', panel);
    }
  }
  return acc.finalizeDetailed();
}

// ---------------------------------------------------------------------------
// Categories 8, 9, 10: cosmetics, mother-baby, supplements
// ---------------------------------------------------------------------------

const COSMETICS_VOLUME_ATTR_NAMES: ReadonlySet<string> = new Set([
  'dung tich',
  'the tich',
  'khoi luong tinh',
  'trong luong tinh',
  'dung tich / trong luong',
  'dung tich/trong luong',
  'dung tich thuc',
  'the tich thuc',
]);

const MOTHER_BABY_WEIGHT_ATTR_NAMES: ReadonlySet<string> = new Set([
  'khoi luong',
  'trong luong',
  'khoi luong tinh',
  'trong luong tinh',
  'dung tich',
  'the tich',
]);

const MOTHER_BABY_SIZE_ATTR_NAMES: ReadonlySet<string> = new Set([
  'kich co',
  'size',
  'kich co bim',
  'size bim',
  'kich co ta',
  'size ta',
]);

const SUPPLEMENTS_SERVING_ATTR_NAMES: ReadonlySet<string> = new Set([
  'lieu dung',
  'cach dung',
  'huong dan su dung',
  'lieu luong',
  'lieu su dung',
]);

function parseSingleVolumeOrWeight(
  rawValue: string,
  foldedValue: string,
  rejectBabyWeightCue: boolean
): string | undefined {
  if (isGenericSentinel(foldedValue)) return undefined;
  if (COMPARATOR_PREFIX_RE.test(foldedValue)) return undefined;
  if (
    /(?<![a-z0-9.])\d{1,4}(?:[.,]\d{1,2})?\s{0,2}[-\u2013~]\s{0,2}\d{1,4}(?:[.,]\d{1,2})?\s{0,2}(?:ml|gr|grams?|g|lit|liters?|litres?|l|kg)(?![a-z0-9])/i.test(
      foldedValue
    )
  ) {
    return undefined;
  }
  if (rejectBabyWeightCue && /(?<![a-z0-9])(?:cho\s{1,2}be|can\s{1,2}nang\s{1,2}be)(?![a-z0-9])/i.test(foldedValue)) {
    return undefined;
  }

  const hits = new Set<string>();
  for (const m of rawValue.matchAll(
    /(?<![\p{L}\d.])(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(ml|gr|gram|grams|g|l[ií]t|liters?|litres?|l|kg)(?![\p{L}\d])/giu
  )) {
    // Reject single-digit + uppercase `G` (e.g. Similac 5G product line, not 5 grams).
    if (/^\d$/.test(m[1]!) && m[2] === 'G') continue;
    const formatted = formatBoundedVolumeOrWeight(m[1]!, m[2]!);
    if (formatted) hits.add(formatted);
  }
  if (hits.size !== 1) return undefined;
  return [...hits][0];
}

function parseMotherBabySize(foldedValue: string): string | undefined {
  if (isGenericSentinel(foldedValue)) return undefined;
  // Strip parenthetical weight/piece hints like "XL (12 - 17kg)" before scanning for size tokens.
  const withoutParens = foldedValue.replace(/\([^()]{0,60}\)/g, ' ');
  const hits = new Set<string>();
  for (const m of withoutParens.matchAll(
    /(?<![a-z0-9])(?:(?:size|co)\s{0,2}[:=]?\s{0,2})?(nb|xxxxl|4xl|xxxl|3xl|xxl|2xl|xl|xs|s|m|l)(?![a-z0-9])/gi
  )) {
    const start = m.index ?? 0;
    const prefix = withoutParens.slice(Math.max(0, start - 6), start);
    // Avoid matching unit letters after digits like "1 L" or "6 M" or "500 g".
    if (/\d\s{0,2}$/.test(prefix)) continue;
    hits.add(`Size ${m[1]!.toUpperCase()}`);
  }
  if (hits.size !== 1) return undefined;
  return [...hits][0];
}

function extractCosmeticsAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (isOriginAttributeName(attr.foldedName)) {
      const country = originCountryFromMarketplaceValue(attr.rawValue);
      if (country) acc.record('origin_country', country);
      continue;
    }
    if (
      !/(?:dong\s{0,2}goi|van\s{0,2}chuyen|bao\s{0,2}bi|shipping)/i.test(attr.foldedName) &&
      COSMETICS_VOLUME_ATTR_NAMES.has(attr.foldedName)
    ) {
      const vol = parseSingleVolumeOrWeight(attr.rawValue, attr.foldedValue, false);
      if (vol) acc.record('volume_ml_g', vol);
    }
  }
  return acc.finalizeDetailed();
}

function extractMotherBabyAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (isOriginAttributeName(attr.foldedName)) {
      const country = originCountryFromMarketplaceValue(attr.rawValue);
      if (country) acc.record('origin_country', country);
      continue;
    }
    if (MOTHER_BABY_SIZE_ATTR_NAMES.has(attr.foldedName)) {
      const size = parseMotherBabySize(attr.foldedValue);
      if (size) acc.record('weight_or_size', size);
      continue;
    }
    if (
      !/(?:dong\s{0,2}goi|van\s{0,2}chuyen|bao\s{0,2}bi|shipping|can\s{0,2}nang)/i.test(
        attr.foldedName
      ) &&
      MOTHER_BABY_WEIGHT_ATTR_NAMES.has(attr.foldedName)
    ) {
      const weight = parseSingleVolumeOrWeight(attr.rawValue, attr.foldedValue, true);
      if (weight) acc.record('weight_or_size', weight);
    }
  }
  return acc.finalizeDetailed();
}

const SERVING_UNIT_PATTERN =
  '(vi[eê]n|gi[oọ]t|g[oó]i|[oố]ng|ml|mu[oỗ]ng|th[iì]a|nh[aá]t|capsules?|tablets?|softgels?|gummies|drops?|scoops?)';

const ENGLISH_SERVING_UNIT_RE = /^(?:capsules?|tablets?|softgels?|gummies|drops?|scoops?)$/;

const SERVING_DAILY_RANGE_RE = new RegExp(
  `(?<![\\p{L}\\d.-])(\\d{1,2})\\s{0,2}[-\\u2013]\\s{0,2}(\\d{1,2})\\s{0,2}${SERVING_UNIT_PATTERN}\\s{0,2}(?:\\/\\s{0,2}(?:ng[aà]y|day)|(?:m[oỗ]i|per)\\s{1,2}(?:ng[aà]y|day)|daily)(?![\\p{L}\\d])`,
  'giu'
);

const SERVING_DAILY_SINGLE_RE = new RegExp(
  `(?<![\\p{L}\\d.-])(\\d{1,2})\\s{0,2}${SERVING_UNIT_PATTERN}\\s{0,2}(?:\\/\\s{0,2}(?:ng[aà]y|day)|(?:m[oỗ]i|per)\\s{1,2}(?:ng[aà]y|day)|daily)(?![\\p{L}\\d])`,
  'giu'
);

const SERVING_PREFIX_RANGE_RE = new RegExp(
  `(?<![\\p{L}\\d])(?:ng[aà]y(?:\\s{1,2}(?:u[oố]ng|d[uù]ng))?|m[oỗ]i\\s{1,2}ng[aà]y(?:\\s{1,2}(?:u[oố]ng|d[uù]ng))?|li[eề]u\\s{1,2}d[uù]ng|serving\\s{1,2}size)\\s{0,2}[:=-]?\\s{0,2}(\\d{1,2})\\s{0,2}[-\\u2013]\\s{0,2}(\\d{1,2})\\s{0,2}${SERVING_UNIT_PATTERN}(?![\\p{L}\\d])`,
  'giu'
);

const SERVING_PREFIX_SINGLE_RE = new RegExp(
  `(?<![\\p{L}\\d])(?:ng[aà]y(?:\\s{1,2}(?:u[oố]ng|d[uù]ng))?|m[oỗ]i\\s{1,2}ng[aà]y(?:\\s{1,2}(?:u[oố]ng|d[uù]ng))?|li[eề]u\\s{1,2}d[uù]ng|serving\\s{1,2}size)\\s{0,2}[:=-]?\\s{0,2}(\\d{1,2})\\s{0,2}${SERVING_UNIT_PATTERN}(?![\\p{L}\\d])`,
  'giu'
);

const SERVING_PER_DOSE_RANGE_RE = new RegExp(
  `(?<![\\p{L}\\d.-])(\\d{1,2})\\s{0,2}[-\\u2013]\\s{0,2}(\\d{1,2})\\s{0,2}${SERVING_UNIT_PATTERN}\\s{0,2}\\/\\s{0,2}(?:l[aầ]n|dose)(?![\\p{L}\\d])`,
  'giu'
);

const SERVING_PER_DOSE_RE = new RegExp(
  `(?<![\\p{L}\\d.-])(\\d{1,2})\\s{0,2}${SERVING_UNIT_PATTERN}\\s{0,2}\\/\\s{0,2}(?:l[aầ]n|dose)(?![\\p{L}\\d])`,
  'giu'
);

function formatDailyServing(amountLabel: string, rawUnit: string): string {
  const unitLower = rawUnit.toLowerCase();
  return ENGLISH_SERVING_UNIT_RE.test(unitLower)
    ? `${amountLabel} ${unitLower} daily`
    : `${amountLabel} ${unitLower}/ngày`;
}

function parseSupplementsServingSize(rawValue: string, foldedValue: string): string | undefined {
  if (isGenericSentinel(foldedValue)) return undefined;

  const hits = new Set<string>();

  for (const re of [SERVING_DAILY_RANGE_RE, SERVING_PREFIX_RANGE_RE]) {
    for (const m of rawValue.matchAll(re)) {
      const a = Number.parseInt(m[1]!, 10);
      const b = Number.parseInt(m[2]!, 10);
      if (Number.isInteger(a) && Number.isInteger(b) && a >= 1 && a < b && b <= 20) {
        hits.add(formatDailyServing(`${a}-${b}`, m[3]!));
      }
    }
  }

  for (const m of rawValue.matchAll(SERVING_PER_DOSE_RANGE_RE)) {
    const a = Number.parseInt(m[1]!, 10);
    const b = Number.parseInt(m[2]!, 10);
    if (Number.isInteger(a) && Number.isInteger(b) && a >= 1 && a < b && b <= 20) {
      hits.add(`${a}-${b} ${m[3]!.toLowerCase()}/lần`);
    }
  }

  // Strip range spans before scanning single-number matches so "1-2 viên/ngày" or
  // "1-2 viên/lần" is not also matched as "2 viên/...".
  const strippedRanges = rawValue
    .replace(SERVING_DAILY_RANGE_RE, ' ')
    .replace(SERVING_PREFIX_RANGE_RE, ' ')
    .replace(SERVING_PER_DOSE_RANGE_RE, ' ');

  for (const re of [SERVING_DAILY_SINGLE_RE, SERVING_PREFIX_SINGLE_RE]) {
    for (const m of strippedRanges.matchAll(re)) {
      const n = Number.parseInt(m[1]!, 10);
      if (Number.isInteger(n) && n >= 1 && n <= 20) {
        hits.add(formatDailyServing(String(n), m[2]!));
      }
    }
  }

  for (const m of strippedRanges.matchAll(SERVING_PER_DOSE_RE)) {
    const n = Number.parseInt(m[1]!, 10);
    if (Number.isInteger(n) && n >= 1 && n <= 20) {
      hits.add(`${n} ${m[2]!.toLowerCase()}/lần`);
    }
  }

  // Fail closed when multiple conflicting dosages exist (for example child vs adult split).
  if (hits.size !== 1) return undefined;
  return [...hits][0];
}

function extractSupplementsAttributes(
  attrs: readonly NormalizedAttribute[]
): MarketplaceAttributeExtractionResult {
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (isOriginAttributeName(attr.foldedName)) {
      const country = originCountryFromMarketplaceValue(attr.rawValue);
      if (country) acc.record('origin_country', country);
      continue;
    }
    if (SUPPLEMENTS_SERVING_ATTR_NAMES.has(attr.foldedName)) {
      const serving = parseSupplementsServingSize(attr.rawValue, attr.foldedValue);
      if (serving) acc.record('serving_size', serving);
    }
  }
  return acc.finalizeDetailed();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const CATEGORY_EXTRACTORS: Readonly<
  Record<string, (attrs: readonly NormalizedAttribute[]) => MarketplaceAttributeExtractionResult>
> = {
  'air-conditioners': extractAirConditionerAttributes,
  refrigerators: extractRefrigeratorAttributes,
  'washing-machines': extractWashingMachineAttributes,
  'air-purifiers': extractAirPurifierAttributes,
  cameras: extractCameraAttributes,
  tvs: extractTvAttributes,
  monitors: extractMonitorAttributes,
  cosmetics: extractCosmeticsAttributes,
  'mother-baby': extractMotherBabyAttributes,
  supplements: extractSupplementsAttributes,
};

function emptyExtractionResult(): MarketplaceAttributeExtractionResult {
  return {
    fields: {},
    conflictedKeys: new Set<string>(),
  };
}

/**
 * Extracts canonical `custom_fields` along with any keys that had within-listing conflicts,
 * allowing multi-listing consensus callers to fail closed on contradictory listings.
 */
export function extractMarketplaceAttributeCustomFieldsDetailed(
  categorySlug: string,
  attributes: unknown
): MarketplaceAttributeExtractionResult {
  if (typeof categorySlug !== 'string') return emptyExtractionResult();
  if (!Object.prototype.hasOwnProperty.call(CATEGORY_EXTRACTORS, categorySlug)) {
    return emptyExtractionResult();
  }
  const extractor = CATEGORY_EXTRACTORS[categorySlug];
  if (!extractor) return emptyExtractionResult();
  const attrs = readNormalizedAttributes(attributes);
  if (attrs.length === 0) return emptyExtractionResult();
  return extractor(attrs);
}

/**
 * Extracts canonical `custom_fields` from raw Vietnamese retailer attributes for any of the
 * 10 Wave E product categories. Returns an empty object for unknown categories, malformed
 * input, sentinel values, or conflicting attributes within the listing.
 */
export function extractMarketplaceAttributeCustomFields(
  categorySlug: string,
  attributes: unknown
): MarketplaceCustomFields {
  return extractMarketplaceAttributeCustomFieldsDetailed(categorySlug, attributes).fields;
}

/**
 * Backward-compatible helper for consumable origin extraction from raw marketplace attributes
 * (`Xuất xứ (Made in)`, `Xuất xứ`, `Nước sản xuất`, `Nơi sản xuất`, `Made in`). Never reads
 * brand-origin attributes (`Xuất xứ thương hiệu` / `brand`) and rejects multi-country values.
 */
export function extractConsumableAttributeCustomFields(
  attributes: unknown
): Record<string, string> {
  const attrs = readNormalizedAttributes(attributes);
  if (attrs.length === 0) return {};
  const acc = new FieldAccumulator();
  for (const attr of attrs) {
    if (!isOriginAttributeName(attr.foldedName)) continue;
    const country = originCountryFromMarketplaceValue(attr.rawValue);
    if (country) acc.record('origin_country', country);
  }
  const finalized = acc.finalize();
  return typeof finalized.origin_country === 'string'
    ? { origin_country: finalized.origin_country }
    : {};
}

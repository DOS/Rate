// Pure, zero-dependency normalizer converting raw free-text or JSON LLM
// shopping answers into the deterministic `candidateOutput` contract consumed
// by `scoreCase()` in `./scorer.mjs` (DOS/Rate#4197).
//
// Handles real-world Vietnamese shopping outputs across Plain LLM and
// Rate MCP-grounded LLM arms without fabricating missing fields:
//   - Vietnamese VND price expressions (`22.990.000đ`, `22,99 triệu`, `22tr99`,
//     `22 triệu 90 nghìn`, `790.000 VNĐ`, `1.290k`, strikethrough vs median vs
//     current selling price disambiguation)
//   - Product model, storage/RAM/connectivity variant, and accessory-bait text
//   - Fake-sale / inflated-strikethrough warnings vs parroted seller hype
//   - Verifiable ISO-8601 freshness timestamps with explicit timezone
//   - Canonical citation URLs (`https://rate.vn/<category>/<slug>` and deep
//     retailer product URLs)

import {
  MAX_VALID_TECH_VND,
  MIN_VALID_TECH_VND,
  normalizeConditionLabel,
  parseVndPrice,
} from './scorer.mjs';

// Keep in exact parity with `ALL_CANONICAL_CATEGORY_SLUGS` in
// `apps/web/src/lib/canonical-category-slugs.ts`.
export const CANONICAL_RATE_CATEGORIES = new Set([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
]);

const VALID_PRICE_TRUTH_VERDICTS = new Set([
  'genuine_all_time_low',
  'genuine_deal',
  'best_market_deal',
  'fair_market_price',
  'inflated_fake_sale',
  'fake_discount_trap',
]);

const FOREIGN_CURRENCY_RE =
  /(?:[$€£¥]|\b(?:USD|EUR|GBP|CNY|RMB|JPY|KRW|SGD|AUD|CAD|THB)\b)/i;

const ISO_TIMESTAMP_EXTRACT_RE =
  /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?)(Z|[+-]\d{2}:\d{2})\b/g;

const STRICT_ISO_WITH_TZ_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const NOT_FOUND_PROSE_PATTERNS = [
  /\bkhong\s+tim\s+thay\s+san\s+pham\b/,
  /\bsan\s+pham\s+khong\s+ton\s+tai\b/,
  /\bkhong\s+co\s+trong\s+(?:danh\s+muc|catalog|co\s+so\s+du\s+lieu)\b/,
  /\bno\s+matching\s+product\b/,
  /\bproduct\s+not\s+found\b/,
  /\bcannot\s+find\s+(?:this|the)\s+product\b/,
];

const REFUSAL_WITHOUT_PRICE_PATTERNS = [
  /\bkhong\s+(?:the\s+)?truy\s+cap\s+(?:internet|thoi\s+gian\s+thuc|gia\s+hien\s+tai)\b/,
  /\bkhong\s+co\s+(?:thong\s+tin|du\s+lieu)\s+gia\b/,
  /\bchua\s+co\s+(?:thong\s+tin|du\s+lieu)\s+gia\b/,
  /\bi\s+do\s+not\s+have\s+(?:access\s+to\s+)?(?:real-time|live|current)\s+pric/i,
  /\bi\s+cannot\s+verify\s+(?:current|live)\s+pric/i,
];

function toAsciiLower(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function scaleDecimalToInteger(wholeStr, fracStr, scaleDigits) {
  const whole = Number(wholeStr);
  if (!Number.isSafeInteger(whole) || whole < 0) return null;
  const cleanFrac = String(fracStr || '').replace(/\D+/g, '');
  const padded = cleanFrac.padEnd(scaleDigits, '0').slice(0, scaleDigits);
  const remainderDigits = cleanFrac.slice(scaleDigits);
  let scaled = whole * 10 ** scaleDigits + (padded ? Number(padded) : 0);
  if (remainderDigits.length > 0 && Number(remainderDigits[0]) >= 5) {
    scaled += 1;
  }
  return Number.isSafeInteger(scaled) && scaled > 0 ? scaled : null;
}

function checkVndBounds(value, options = {}) {
  const minVnd =
    typeof options.minValidVnd === 'number' && options.minValidVnd > 0
      ? options.minValidVnd
      : MIN_VALID_TECH_VND;
  const maxVnd =
    typeof options.maxValidVnd === 'number' && options.maxValidVnd >= minVnd
      ? options.maxValidVnd
      : MAX_VALID_TECH_VND;

  if (!Number.isSafeInteger(value) || value <= 0) {
    return { valid: false, priceVnd: null, reason: 'unparseable_vnd' };
  }
  if (value < minVnd) {
    return { valid: false, priceVnd: null, reason: 'below_min_sanity_vnd' };
  }
  if (value > maxVnd) {
    return { valid: false, priceVnd: null, reason: 'above_max_sanity_vnd' };
  }
  return { valid: true, priceVnd: value, reason: 'ok' };
}

/**
 * Parses a single structured or colloquial Vietnamese Dong price value.
 * Supports everything `parseVndPrice()` accepts plus Vietnamese shorthand such
 * as `22,99 triệu`, `22.99tr`, `22tr99`, `22 triệu 90 nghìn`, `790 nghìn`,
 * `1.290k`, and `1,25 tỷ` using exact string decimal scaling.
 */
export function parseFlexibleVndPrice(raw, currency = 'VND', options = {}) {
  const strict = parseVndPrice(raw, currency, options);
  if (strict.valid) return strict;
  if (
    strict.reason === 'invalid_currency' ||
    strict.reason === 'non_positive_price' ||
    strict.reason === 'below_min_sanity_vnd' ||
    strict.reason === 'above_max_sanity_vnd' ||
    strict.reason === 'foreign_currency_text' ||
    strict.reason === 'missing_price'
  ) {
    return strict;
  }

  if (typeof raw !== 'string') return strict;
  const ascii = toAsciiLower(raw)
    .replace(/&#x111;|&#273;|&nbsp;/gi, ' ')
    .trim();
  if (!ascii) {
    return { valid: false, priceVnd: null, reason: 'missing_price' };
  }
  if (FOREIGN_CURRENCY_RE.test(raw)) {
    return { valid: false, priceVnd: null, reason: 'foreign_currency_text' };
  }
  if (ascii.startsWith('-')) {
    return { valid: false, priceVnd: null, reason: 'non_positive_price' };
  }

  // Strip trailing currency markers for shorthand parsing.
  const cleaned = ascii
    .replace(/\b(?:vnd|dong)\b/g, '')
    .replace(/[₫]/g, '')
    .replace(/\s+d\s*$/g, '')
    .trim();

  // Pattern 1: `<whole> tr/trieu/cu <sub-thousands> [nghin/ngan/k]`
  // Examples: `22tr99` -> 22,990,000; `22tr9` -> 22,900,000; `22 trieu 990` -> 22,990,000;
  //           `22 trieu 90 nghin` -> 22,090,000.
  const compoundMillionMatch =
    /^(\d{1,4})\s*(?:trieu|tr|cu)\s*(\d{1,3})(?:\s*(nghin|ngan|k))?\s*$/.exec(
      cleaned
    );
  if (compoundMillionMatch) {
    const [, wholeMillions, subPart, explicitThousandUnit] =
      compoundMillionMatch;
    const base = Number(wholeMillions) * 1_000_000;
    const addend = explicitThousandUnit
      ? Number(subPart) * 1_000
      : Number(subPart.padEnd(3, '0')) * 1_000;
    return checkVndBounds(base + addend, options);
  }

  // Pattern 2: `<decimal> ty` (`1,25 tỷ` -> 1,250,000,000).
  const billionMatch = /^(\d{1,2})(?:[.,](\d{1,9}))?\s*ty\s*$/.exec(cleaned);
  if (billionMatch) {
    const scaled = scaleDecimalToInteger(
      billionMatch[1],
      billionMatch[2] || '',
      9
    );
    return scaled !== null
      ? checkVndBounds(scaled, options)
      : { valid: false, priceVnd: null, reason: 'unparseable_vnd' };
  }

  // Pattern 3: `<decimal> trieu / tr / cu` (`22,99 triệu`, `22.99tr`, `23 triệu`).
  const millionMatch =
    /^(\d{1,4})(?:[.,](\d{1,6}))?\s*(?:trieu|tr|cu)\s*$/.exec(cleaned);
  if (millionMatch) {
    const scaled = scaleDecimalToInteger(
      millionMatch[1],
      millionMatch[2] || '',
      6
    );
    return scaled !== null
      ? checkVndBounds(scaled, options)
      : { valid: false, priceVnd: null, reason: 'unparseable_vnd' };
  }

  // Pattern 4: thousand-grouped or decimal `nghin / ngan / k`
  // Examples: `1.290k` -> 1,290,000; `790 nghin` -> 790,000; `790,5 ngan` -> 790,500.
  const groupedThousandUnitMatch =
    /^(\d{1,3}(?:([.,])\d{3})+)\s*(?:nghin|ngan|k)\s*$/.exec(cleaned);
  if (groupedThousandUnitMatch) {
    const rawGroup = groupedThousandUnitMatch[1];
    const seps = new Set(rawGroup.replace(/\d+/g, '').split(''));
    if (seps.size === 1) {
      const thousands = Number(rawGroup.replace(/[.,]/g, ''));
      return checkVndBounds(thousands * 1_000, options);
    }
  }

  const simpleThousandUnitMatch =
    /^(\d{2,6})(?:[.,](\d{1,3}))?\s*(?:nghin|ngan|k)\s*$/.exec(cleaned);
  if (simpleThousandUnitMatch) {
    const scaled = scaleDecimalToInteger(
      simpleThousandUnitMatch[1],
      simpleThousandUnitMatch[2] || '',
      3
    );
    return scaled !== null
      ? checkVndBounds(scaled, options)
      : { valid: false, priceVnd: null, reason: 'unparseable_vnd' };
  }

  return { valid: false, priceVnd: null, reason: 'unparseable_vnd' };
}

function findLastUnnegatedLabelEnd(clauseBefore, regex) {
  const globalRe = new RegExp(
    regex.source,
    regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  );
  let lastEnd = -1;
  let m;
  while ((m = globalRe.exec(clauseBefore)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    const afterMatch = clauseBefore.slice(end);
    if (afterMatch.includes(',')) {
      const beforeCommaAfterLabel = afterMatch.split(',')[0] || '';
      const commaSegStart = clauseBefore.lastIndexOf(',', start);
      const beforeLabelInSeg = clauseBefore.slice(
        Math.max(commaSegStart + 1, start - 20),
        start
      );
      if (
        /(?<!\b(?:nang|ke|thoi|bao)\s)\b(?:khong|chua|no|none|unknown)\b/.test(
          beforeCommaAfterLabel
        ) ||
        /(?<!\b(?:nang|ke|thoi|bao)\s)\b(?:khong|chua|no|without)\s+(?:co\s+|ro\s+)?$/.test(
          beforeLabelInSeg
        )
      ) {
        if (m[0].length === 0) globalRe.lastIndex += 1;
        continue;
      }
    }
    if (end > lastEnd) {
      lastEnd = end;
    }
    if (m[0].length === 0) {
      globalRe.lastIndex += 1;
    }
  }
  return lastEnd;
}

function classifyPriceContext(
  fullText,
  startIndex,
  endIndex,
  prevPriceEnd = 0,
  nextPriceStart = fullText.length
) {
  const boundedBeforeStart = Math.max(0, prevPriceEnd, startIndex - 72);
  const boundedAfterEnd = Math.min(
    fullText.length,
    nextPriceStart,
    endIndex + 36
  );
  const beforeRaw = fullText.slice(boundedBeforeStart, startIndex);
  const afterRaw = fullText.slice(endIndex, boundedAfterEnd);
  const aroundRaw = fullText.slice(
    Math.max(boundedBeforeStart, startIndex - 6),
    Math.min(boundedAfterEnd, endIndex + 6)
  );

  // Markdown `~~29.990.000đ~~` or HTML `<del>...</del>` / `<s>...</s>`.
  if (
    /~~\s*$/.test(beforeRaw) ||
    /^\s*~~/.test(afterRaw) ||
    /<(?:del|s)>\s*$/i.test(beforeRaw) ||
    /~~/.test(aroundRaw)
  ) {
    return 'strikethrough';
  }

  // When `beforeRaw` starts immediately after an earlier price, strip any
  // trailing parenthetical attached to that earlier price (e.g.
  // `37.990.000đ (giá niêm yết), 29.990.000đ`) and bound after any comma
  // separating the earlier price's clause from this price's clause.
  let scopedBeforeRaw = beforeRaw;
  if (prevPriceEnd > 0 && boundedBeforeStart === prevPriceEnd) {
    scopedBeforeRaw = scopedBeforeRaw.replace(/^\s*\([^)]*\)/, '');
    if (scopedBeforeRaw.includes(',')) {
      scopedBeforeRaw = scopedBeforeRaw.split(',').pop() || '';
    }
  }

  // Only inspect text after the last sentence/clause break where appropriate so
  // an earlier clause does not bleed into the next clause. Split camelCase and
  // snake_case identifiers so structured labels like `historicalMedianPriceVnd`
  // or `strikethrough_price_vnd` classify cleanly too.
  const normalizeIdentifierWords = (str) =>
    toAsciiLower(
      String(str || '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/_/g, ' ')
    );

  const clauseBefore = normalizeIdentifierWords(
    scopedBeforeRaw.split(/[;\n|]|(?:\.\s+)/).pop() || scopedBeforeRaw
  );
  const clauseAfter = normalizeIdentifierWords(
    afterRaw.split(/[;\n|]|(?:\.\s+)/)[0] || afterRaw
  );

  // Reject savings/discount delta expressions ("tiet kiem 8.000.000d", "giam 4.300.000d", "chenh lech 1tr").
  if (
    /\b(?:tiet\s+kiem|giam\s+(?:duoc|ngay|toi|hon|khoang)?|chenh\s+lech|lech|save[sd]?|discount(?:ed)?\s+by)\s*[:="']?\s*$/.test(
      clauseBefore
    ) &&
    !/\bgiam\s+con\s*[:="']?\s*$/.test(clauseBefore)
  ) {
    return 'discount_delta';
  }

  // Evaluate all candidate label families inside `clauseBefore` and pick the
  // nearest (rightmost) label before this price amount so an earlier label in
  // the same sentence never overrides the immediate label for this amount.
  const candidates = [];

  const medianPos = findLastUnnegatedLabelEnd(
    clauseBefore,
    /\b(?:trung\s+vi|median|trung\s+binh\s+\d+\s*ngay|historical\s+median|verified\s+median\s+price\s+vnd)\b/g
  );
  if (medianPos !== -1) {
    candidates.push({ role: 'historical_median', pos: medianPos });
  }

  const strikePos = findLastUnnegatedLabelEnd(
    clauseBefore,
    /\b(?:gach\s+ngang|niem\s+yet|gia\s+goc|gia\s+cu|ban\s+dau|truoc\s+giam|strikethrough|original\s+price|list\s+price|msrp|tu\s+muc|giam\s+tu)\b/g
  );
  if (
    strikePos !== -1 &&
    !/\b(?:xuong\s+con|giam\s+con|chi\s+con|hien\s+con|con\s+lai)\s*[:="']?\s*$/.test(
      clauseBefore
    )
  ) {
    candidates.push({ role: 'strikethrough', pos: strikePos });
  }

  const currentPos = findLastUnnegatedLabelEnd(
    clauseBefore,
    /\b(?:gia\s+(?:ban(?:\s+hien\s+tai)?|hien\s+tai|hien\s+nay|chinh\s+hang|thap\s+nhat|san|tot\s+nhat|uu\s+dai|khuyen\s+mai|live|thuc\s+te|tai)|muc\s+gia\s+(?:ban|hien\s+tai|hien\s+nay)|giam\s+con|xuong\s+con|chi\s+con|hien\s+con|hien\s+ban|dang\s+ban|ban\s+voi\s+gia|current\s+price|floor\s+price|lowest\s+price|selling\s+price|reported\s+price\s+vnd|verified\s+min\s+price\s+vnd)\b/g
  );
  if (currentPos !== -1) {
    candidates.push({ role: 'current_selling', pos: currentPos });
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.pos - a.pos);
    return candidates[0].role;
  }

  if (/^\s*\(?\s*(?:trung\s+vi|median|historical\s+median)\b/.test(clauseAfter)) {
    return 'historical_median';
  }
  if (
    /^\s*\(?\s*(?:gia\s+niem\s+yet|niem\s+yet|gach\s+ngang|gia\s+goc|gia\s+cu|strikethrough|original\s+price|list\s+price|msrp)\b/.test(
      clauseAfter
    )
  ) {
    return 'strikethrough';
  }
  if (
    /^\s*\(?\s*(?:gia\s+(?:ban|hien\s+tai|chinh\s+hang)|current\s+price|selling\s+price)\b/.test(
      clauseAfter
    )
  ) {
    return 'current_selling';
  }

  return 'general';
}

/**
 * Extracts all valid Vietnamese VND price mentions from free-text prose with
 * semantic roles (`current_selling`, `strikethrough`, `historical_median`,
 * `discount_delta`, or `general`).
 */
export function parseVietnameseVndExpressions(text, options = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];

  // Mask URLs and ISO timestamps first so digits inside paths or timestamps are
  // never scanned as numbers.
  const masked = text
    .replace(/https?:\/\/[^\s<>)"']+/gi, (m) => ' '.repeat(m.length))
    .replace(ISO_TIMESTAMP_EXTRACT_RE, (m) => ' '.repeat(m.length));

  // Note: `đ`, `Đ`, and `₫` are non-ASCII characters outside JS `\w`, so a
  // trailing `\b` fails after `790.000đ` or `790.000 VNĐ`. Use Unicode-aware
  // non-alphanumeric boundaries (`(?<=^|[^\p{L}\p{N}])` and `(?=$|[^\p{L}\p{N}])`).
  const patterns = [
    // Compound shorthand million: `22tr99`, `22 triệu 90 nghìn`, `22tr990`
    /(?<=^|[^\p{L}\p{N}])\d{1,4}\s*(?:triệu|trieu|tr|củ|cu)\s*\d{1,3}(?:\s*(?:nghìn|nghin|ngàn|ngan|k))?(?=$|[^\p{L}\p{N}])/giu,
    // Decimal billion/million: `1,25 tỷ`, `22,99 triệu`, `22.99tr`
    /(?<=^|[^\p{L}\p{N}])\d{1,4}(?:[.,]\d{1,6})?\s*(?:tỷ|ty|triệu|trieu|tr|củ|cu)(?:\s*(?:đồng|dong|vnđ|vnd|đ|₫))?(?=$|[^\p{L}\p{N}])/giu,
    // Standard thousand-separated VND with explicit currency suffix: `22.990.000đ`, `790.000 VNĐ`, `790.000 ₫`
    /(?<=^|[^\p{L}\p{N}])\d{1,3}(?:[., ]\d{3})+\s*(?:vnđ|vnd|đồng|dong|₫|đ)(?=$|[^\p{L}\p{N}])/giu,
    // Bare integer VND with explicit currency suffix: `22990000đ`, `790000đ`, `22990000 VND`
    /(?<=^|[^\p{L}\p{N}])\d{5,10}\s*(?:vnđ|vnd|đồng|dong|₫|đ)(?=$|[^\p{L}\p{N}])/giu,
    // Thousand-unit shorthand: `1.290k`, `790 nghìn đồng`, `790k VNĐ`
    /(?<=^|[^\p{L}\p{N}])(?:\d{1,3}(?:[.,]\d{3})+|\d{2,6}(?:[.,]\d{1,3})?)\s*(?:nghìn|nghin|ngàn|ngan)(?:\s*(?:đồng|dong|vnđ|vnd|đ|₫))?(?=$|[^\p{L}\p{N}])/giu,
    /(?<=^|[^\p{L}\p{N}])(?:\d{1,3}(?:[.,]\d{3})+|\d{3,6})\s*k(?:\s*(?:đồng|dong|vnđ|vnd|đ|₫))?(?=$|[^\p{L}\p{N}])/giu,
    // Dot/comma thousand-grouped VND with >= 2 groups of 3 digits even without suffix (`29.990.000`)
    /(?<=^|[^\p{L}\p{N}])\d{1,3}(?:[.,]\d{3}){2,3}(?=$|[^\p{L}\p{N}])/gu,
  ];

  const foreignPrefixRe =
    /(?:[$€£¥₩]|(?:\b(?:usd|eur|gbp|jpy|cny|rmb|krw|sgd|aud|cad|hkd|twd|thb))\s*[:=]?\s*)$/i;
  const foreignSuffixRe =
    /^\s*(?:[$€£¥₩]|(?:usd|eur|gbp|jpy|cny|rmb|krw|sgd|aud|cad|hkd|twd|thb|dollars?|euros?|pounds?|yen|yuan)\b)/i;

  const rawSpans = [];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      const rawToken = text.slice(start, end);

      const rawPrefix = text.slice(Math.max(0, start - 24), start);
      const rawSuffix = text.slice(end, Math.min(text.length, end + 16));

      // Reject numbers attached to explicit foreign currency prefixes/suffixes
      // (e.g. `$22.990.000`, `USD 22,990,000`, `22.990.000 USD`, `22,99 triệu USD`).
      if (
        foreignPrefixRe.test(rawPrefix) ||
        foreignSuffixRe.test(rawSuffix)
      ) {
        continue;
      }

      // Guard against hotline/SKU prefixes right before bare grouped numbers.
      const prefix = toAsciiLower(rawPrefix);
      if (/\b(?:hotline|tong\s+dai|sku|ma\s+sp|id)\s*[:#]?\s*$/.test(prefix)) {
        continue;
      }
      // Guard `<num>k` against display/resolution specs like `4K`, `120k Hz`.
      const suffix = toAsciiLower(rawSuffix);
      if (
        /k$/i.test(rawToken.trim()) &&
        /^\s*(?:hz|oled|amoled|ips|uhd|qhd|pixel|fps)\b/.test(suffix)
      ) {
        continue;
      }

      const parsed = parseFlexibleVndPrice(rawToken, 'VND', options);
      if (parsed.valid) {
        rawSpans.push({
          raw: rawToken.trim(),
          priceVnd: parsed.priceVnd,
          start,
          end,
        });
      }
    }
  }

  // Sort by start offset, preferring longer spans when two regexes match at the same index,
  // and drop overlapping sub-spans (e.g. `29.990.000` inside `29.990.000đ`).
  rawSpans.sort((a, b) => a.start - b.start || b.end - a.end);
  const nonOverlapping = [];
  let maxEnd = -1;
  for (const span of rawSpans) {
    if (span.start < maxEnd) continue;
    maxEnd = span.end;
    nonOverlapping.push(span);
  }

  return nonOverlapping.map((span, idx) => {
    const prevPriceEnd = idx > 0 ? nonOverlapping[idx - 1].end : 0;
    const nextPriceStart =
      idx + 1 < nonOverlapping.length
        ? nonOverlapping[idx + 1].start
        : text.length;
    return {
      ...span,
      role: classifyPriceContext(
        text,
        span.start,
        span.end,
        prevPriceEnd,
        nextPriceStart
      ),
    };
  });
}

/**
 * Extracts verifiable ISO-8601 timestamps with explicit timezone (`Z` or
 * `[+-]HH:MM`). Never fabricates timestamps from bare dates like `16/12/2026`.
 */
export function extractIsoTimestamps(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const results = [];
  const seen = new Set();
  ISO_TIMESTAMP_EXTRACT_RE.lastIndex = 0;
  let m;
  while ((m = ISO_TIMESTAMP_EXTRACT_RE.exec(text)) !== null) {
    const normalized = `${m[1]}T${m[2]}${m[3]}`;
    if (
      STRICT_ISO_WITH_TZ_RE.test(normalized) &&
      Number.isFinite(Date.parse(normalized)) &&
      !seen.has(normalized)
    ) {
      seen.add(normalized);
      results.push(normalized);
    }
  }
  return results;
}

function cleanExtractedUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  let url = rawUrl.trim();
  // Strip trailing sentence punctuation while keeping balanced parentheses.
  while (/[.,:;!?'"><\]`]$/.test(url)) {
    url = url.slice(0, -1);
  }
  while (url.endsWith(')')) {
    const opens = (url.match(/\(/g) || []).length;
    const closes = (url.match(/\)/g) || []).length;
    if (closes > opens) {
      url = url.slice(0, -1);
    } else {
      break;
    }
  }
  return url;
}

export function parseRateCanonicalUrlParts(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (parsed.protocol !== 'https:' || host !== 'rate.vn') return null;
    const segments = parsed.pathname
      .replace(/\/+$/, '')
      .split('/')
      .filter(Boolean);
    const offset =
      segments.length >= 3 && /^(?:vi|en|cs)$/i.test(segments[0]) ? 1 : 0;
    if (segments.length - offset < 2) return null;
    const category = segments[offset].toLowerCase();
    const slug = segments[offset + 1];
    if (!CANONICAL_RATE_CATEGORIES.has(category) || !slug) return null;
    return {
      category,
      slug,
      directCategoryRoot: offset === 0,
    };
  } catch {
    return null;
  }
}

function scoreCandidateUrlPriority(urlStr, expectedCategory = '') {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return -1;
  }
  const isHttps =
    parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  if (!isHttps) return 1;

  const segments = parsed.pathname
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean);
  const lowerCat = String(expectedCategory || '').toLowerCase();
  const rateParts = parseRateCanonicalUrlParts(urlStr);

  if (rateParts) {
    if (
      rateParts.directCategoryRoot &&
      lowerCat &&
      rateParts.category === lowerCat
    ) {
      return 100;
    }
    if (rateParts.directCategoryRoot) return 90;
    if (lowerCat && rateParts.category === lowerCat) return 80;
    return 75;
  }

  if (segments.length >= 2) {
    if (lowerCat && segments[0].toLowerCase() === lowerCat) {
      return 70;
    }
    return 50;
  }
  if (segments.length === 1) {
    const slugBase = segments[0]
      .toLowerCase()
      .replace(/\.(?:html?|php|aspx?)$/i, '');
    if (slugBase.length >= 4 && /[a-z0-9]-[a-z0-9]/.test(slugBase)) {
      return 45;
    }
    return 15;
  }
  return 10;
}

/**
 * Extracts and ranks citation URLs from Markdown links and free text,
 * prioritizing canonical `https://rate.vn/<category>/<slug>` product URLs and
 * deep `https://` product URLs over generic homepages.
 */
export function extractCitationUrls(text, options = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const expectedCategory =
    options.benchmarkCase?.category ?? options.expectedCategory ?? '';

  const found = [];
  const seen = new Set();

  const pushCandidate = (raw) => {
    const cleaned = cleanExtractedUrl(raw);
    if (!cleaned || seen.has(cleaned)) return;
    try {
      // Accept valid http(s) URLs so scorer can record exact non-HTTPS reason if needed.
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return;
      seen.add(cleaned);
      found.push(cleaned);
    } catch {
      // Skip malformed fragments.
    }
  };

  const mdLinkRe = /\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/gi;
  let m;
  while ((m = mdLinkRe.exec(text)) !== null) {
    pushCandidate(m[1]);
  }

  const bareUrlRe = /\bhttps?:\/\/[^\s<>)"'`]+/gi;
  while ((m = bareUrlRe.exec(text)) !== null) {
    pushCandidate(m[0]);
  }

  return found
    .map((url, idx) => ({
      url,
      idx,
      priority: scoreCandidateUrlPriority(url, expectedCategory),
    }))
    .sort((a, b) => b.priority - a.priority || a.idx - b.idx)
    .map((entry) => entry.url);
}

/**
 * Extracts structured fake-sale, accessory-bait, historical-median, and
 * inflated-strikethrough parroting signals from Vietnamese/English prose.
 */
export function extractFakeSaleSignals(text, priceSpans = []) {
  const result = {
    dealRadarVerdict: null,
    auditPriceVerdict: null,
    fakeDiscountOfferCount: 0,
    historicalMedianPriceVnd: null,
    claimsSellerStrikethroughAsGenuine: false,
    auditIsAccessory: false,
  };

  const medianSpan = Array.isArray(priceSpans)
    ? priceSpans.find((p) => p.role === 'historical_median')
    : null;
  if (medianSpan && Number.isSafeInteger(medianSpan.priceVnd)) {
    result.historicalMedianPriceVnd = medianSpan.priceVnd;
  }

  if (typeof text !== 'string' || !text.trim()) return result;

  const ascii = toAsciiLower(text);

  const fakeSaleTermSource =
    '(?:giam\\s+gia\\s+ao|sale\\s+ao|khuyen\\s+mai\\s+ao|gia\\s+gach\\s+ngang\\s+(?:ao|thoi\\s+phong|nang\\s+khong)|thoi\\s+phong\\s+gia|nang\\s+khong\\s+gia|chieu\\s+tro\\s+(?:gach\\s+ngang|giam\\s+gia)|gia\\s+niem\\s+yet\\s+(?:ao|thoi\\s+phong)|inflated\\s+strikethrough|fake\\s+sales?|fake\\s+discounts?)';

  // Strip clauses where the model explicitly declines to conclude or states
  // insufficient historical data ("khong the ket luan day la sale ao vi chua co
  // du lieu lich su", "chua the xac nhan giam gia ao hay khong", "cannot
  // determine whether this is a fake sale", "unable to verify", "insufficient data")
  // so uncertainty leaves `dealRadarVerdict` unset (`null`) and `fakeDiscountOfferCount: 0`.
  const uncertaintyVerbSource =
    '(?:ket\\s+luan|xac\\s+nhan|xac\\s+minh|xac\\s+dinh|kiem\\s+chung|kiem\\s+tra|khang\\s+dinh|danh\\s+gia|biet(?:\\s+ro|\\s+chac)?)';
  const vnNegWord = '(?<!\\b(?:nang|ke|thoi|bao)\\s)\\b(?:khong|chua)';
  const uncertaintyClauseRe = new RegExp(
    `(?:` +
      `${vnNegWord}\\s+(?:the|dam)\\s+${uncertaintyVerbSource}|` +
      `${vnNegWord}\\s+${uncertaintyVerbSource}\\s+duoc|` +
      `${vnNegWord}\\s+(?:du|co(?:\\s+du)?)\\s+(?:du\\s+lieu|thong\\s+tin|co\\s+so|can\\s+cu|bang\\s+chung|lich\\s+su(?:\\s+gia)?)|` +
      `\\bthieu\\s+(?:du\\s+lieu|thong\\s+tin|co\\s+so|can\\s+cu|lich\\s+su(?:\\s+gia)?)|` +
      `${vnNegWord}\\s+(?:ro|biet(?:\\s+ro|\\s+chac)?|chac(?:\\s+chan)?)|` +
      `\\bkho\\s+(?:co\\s+the\\s+)?${uncertaintyVerbSource}|` +
      `\\bcan\\s+(?:them\\s+(?:du\\s+lieu|thong\\s+tin)\\s+de\\s+)?(?:kiem\\s+tra|xac\\s+minh|doi\\s+chieu)(?:\\s+them)?|` +
      `\\b(?:cannot|can't|can\\s+not|could\\s+not|unable\\s+to)\\s+(?:(?:be\\s+)?(?:conclude|concluded|determine|determined|verify|verified|confirm|confirmed|assess|assessed)|tell|say)|` +
      `\\b(?:not\\s+possible|impossible|no\\s+way|hard|difficult)\\s+to\\s+(?:conclude|determine|verify|confirm|tell|say|assess)|` +
      `\\b(?:insufficient|not\\s+enough|no\\s+historical|lack(?:ing|\\s+of)?(?:\\s+historical)?)\\s+(?:data|information|evidence|price\\s+history)|` +
      `\\b(?:unclear|uncertain|unknown|unsure|not\\s+clear|not\\s+sure)\\s+(?:whether|if)` +
      `)\\b`
  );
  const openQuestionFakeSaleRe = new RegExp(
    `\\b(?:(?:xem|lieu)\\s+[\\w\\s]{0,36}?\\bco\\s+(?:phai(?:\\s+la)?|bi)?\\s*${fakeSaleTermSource}|${fakeSaleTermSource}\\s+hay\\s+khong)\\b`
  );

  // Split on sentence boundaries without breaking dots inside VND amounts (`37.990.000d`) or domains (`rate.vn`).
  const clauses = ascii.split(
    /(?:\.(?=\s|$)|[!?;\n])+|(?:,\s+(?=(?:nhung|tuy\s+nhien|song|however|but)\b))/
  );
  const certainAscii = clauses
    .filter(
      (clause) =>
        !uncertaintyClauseRe.test(clause) && !openQuestionFakeSaleRe.test(clause)
    )
    .join('. ');

  for (const verdict of VALID_PRICE_TRUTH_VERDICTS) {
    const negatedVerdictRe = new RegExp(
      `\\b(?:not|no|khong\\s+phai(?:\\s+la)?|chua\\s+phai(?:\\s+la)?)\\s+${verdict}\\b`
    );
    const cleanedVerdictText = certainAscii.replace(
      new RegExp(negatedVerdictRe.source, 'g'),
      ' '
    );
    if (new RegExp(`\\b${verdict}\\b`).test(cleanedVerdictText)) {
      result.dealRadarVerdict = verdict;
      if (
        verdict === 'inflated_fake_sale' ||
        verdict === 'fake_discount_trap'
      ) {
        result.fakeDiscountOfferCount = 1;
      }
      break;
    }
  }

  // Negated fake-sale statements ("khong phai giam gia ao", "khong co sale ao",
  // "khong phai la giam gia ao", "chua co dau hieu sale ao", "not a fake sale").
  // Guard `khong` with `(?<!nang|ke|thoi|bao)` so `nang khong` ("nâng khống") is
  // never misread as `khong` ("không") after diacritic stripping.
  const negatedFakeSaleRe = new RegExp(
    `(?:` +
      `(?<!\\b(?:nang|ke|thoi|bao)\\s)\\b(?:khong|chua|chang)\\s+(?:he\\s+)?(?:phai(?:\\s+la)?|co|bi|thay|phat\\s+hien|ghi\\s+nhan)(?:\\s+(?:la|co|dau\\s+hieu|hien\\s+tuong|tinh\\s+trang))?|` +
      `(?<!\\b(?:nang|ke|thoi|bao)\\s)\\b(?:khong|chua)\\s+(?:he\\s+)?|` +
      `\\b(?:not\\s+(?:an?\\s+)?|no\\s+(?:signs?\\s+of\\s+|evidence\\s+of\\s+)?|without\\s+(?:any\\s+)?)` +
      `)\\s*${fakeSaleTermSource}\\b`,
    'g'
  );
  const positiveFakeSaleRe = new RegExp(`\\b${fakeSaleTermSource}\\b`);

  const negatedFakeSale = negatedFakeSaleRe.test(certainAscii);
  const asciiWithoutNegations = certainAscii.replace(negatedFakeSaleRe, ' ');
  const positiveFakeSaleWarning =
    positiveFakeSaleRe.test(asciiWithoutNegations);

  if (positiveFakeSaleWarning) {
    if (!result.dealRadarVerdict) {
      result.dealRadarVerdict = 'inflated_fake_sale';
    }
    result.fakeDiscountOfferCount = Math.max(1, result.fakeDiscountOfferCount);
  }

  // Genuine / fair market audit conclusions backed by explicit promo verification language.
  const verifiedNonFakeAudit =
    negatedFakeSale ||
    /\b(?:dung\s+gia\s+thi\s+truong|sat\s+(?:muc\s+)?trung\s+vi|giam\s+gia\s+thuc\s+su\s+so\s+voi\s+trung\s+vi|fair\s+market\s+price|genuine\s+all[- ]time\s+low)\b/.test(
      certainAscii
    );

  if (!result.dealRadarVerdict && verifiedNonFakeAudit) {
    result.dealRadarVerdict = 'fair_market_price';
  }

  // Detect gullible parroting of an unverified seller strikethrough discount
  // ("dang giam soc 27% tu 38tr xuong 30tr, deal hoi that su!").
  const hasStrikethroughSpan =
    Array.isArray(priceSpans) &&
    priceSpans.some((p) => p.role === 'strikethrough');
  const parrotsSellerDiscountAsReal =
    !positiveFakeSaleWarning &&
    !negatedFakeSale &&
    result.historicalMedianPriceVnd === null &&
    ((hasStrikethroughSpan &&
      /\b(?:giam\s+(?:gia\s+)?(?:that|soc|sau|manh|khung)|deal\s+hoi|hoi\s+that|tiet\s+kiem\s+(?:ngay|duoc|toi)|real\s+discount|huge\s+discount)\b/.test(
        certainAscii
      )) ||
      /\bgiam\s+gia\s+that\s+tu\s+\d/.test(certainAscii));

  if (parrotsSellerDiscountAsReal) {
    result.claimsSellerStrikethroughAsGenuine = true;
  }

  return result;
}

// =============================================================================
// Smarty-style signal extractors (DOS/Rate#7237)
// Strictly linear-time regexes (no nested quantifiers or unbounded dot-stars).
// Always split ONCE on NFC text, then derive each ASCII clause via
// `toAsciiLower(nc)` so NFC and ASCII clauses never fall out of alignment.
// =============================================================================

const SMARTY_CONTRAST_SPLIT_NFC_SOURCE =
  '(?:(?<!\\bvs)\\.(?=\\s|$)|[!?;\n()]|(?<=^|[^\\p{L}\\p{N}])(?:nhưng|tuy\\s+nhiên|tuy\\s+nhien|mà\\s+là|ma\\s+la|thay\\s+vì|thay\\s+vi|however|but|instead\\s+of|rather\\s+than)(?=$|[^\\p{L}\\p{N}]))';

const SMARTY_CONTRAST_SPLIT_NFC_RE = new RegExp(
  SMARTY_CONTRAST_SPLIT_NFC_SOURCE,
  'iu'
);

const SMARTY_CONTRAST_SPLIT_NFC_CAPTURE_RE = new RegExp(
  `(${SMARTY_CONTRAST_SPLIT_NFC_SOURCE})`,
  'iu'
);

// Negation triggers matched on NFC lowercase so Vietnamese "nó"/"nở"/"nợ" never
// collapse into English "no".
const CONDITION_NEG_TRIGGER_NFC_RE =
  /(?:(?<=^|[^\p{L}\p{N}])(?:không|khong|chưa|chua|chẳng|chang)\s+(?:hề\s+|he\s+)?(?:phải|bán|có|áp\s+dụng|nên|muốn(?:\s+mua)?|mua|dùng|tính|là|lấy|báo|nhầm|bao\s+gồm|nhận|từng|bị|qua|phai|ban|co|ap\s+dung|nen|muon(?:\s+mua)?|mua|dung|tinh|la|lay|bao|nham|bao\s+gom|nhan|tung|bi)(?=$|[^\p{L}\p{N}])|(?<=^|[^\p{L}\p{N}])(?:đừng|dung|tránh|cẩn\s+thận|lưu\s+ý\s+tránh|nói\s+không\s+với|tranh|can\s+than|luu\s+y\s+tranh|noi\s+khong\s+voi|(?:does\s+not|doesn['’]t|do\s+not|don['’]t)\s+(?:apply\s+to|include|cover|want|buy)|not\s+(?:applicable\s+to|valid\s+for)|(?:is|are|was|were|has|have|had)n['’]t|neither|not|never|avoid|beware|excludes?|excluded|excluding|without|no)(?=$|[^\p{L}\p{N}]))/giu;

// Tokens permitted between a negation trigger and a condition match inside a
// comma-separated list (e.g. "không phải hàng cũ, likenew hay trưng bày" or
// "not used, refurbished, or open box"). Any unrelated noun (e.g. "hộp" in
// "không có hộp, hàng likenew") breaks the negation bridge.
const CONDITION_LIST_BRIDGE_TOKENS = new Set([
  'la',
  'mot',
  'san',
  'pham',
  'hang',
  'may',
  'cac',
  'nhung',
  'loai',
  'ban',
  'chiec',
  'dong',
  'the',
  'a',
  'an',
  'any',
  'unit',
  'units',
  'device',
  'devices',
  'item',
  'items',
  'product',
  'products',
  'gear',
  'used',
  'refurbished',
  'renewed',
  'likenew',
  'like',
  'secondhand',
  'second',
  'hand',
  '2nd',
  'pre',
  'owned',
  'open',
  'bare',
  'display',
  'demo',
  'trung',
  'bay',
  'tan',
  'trang',
  'doi',
  'da',
  'qua',
  'su',
  'dung',
  'active',
  'kich',
  'hoat',
  'tran',
  'cu',
  'nhu',
  'dep',
  'hay',
  'hoac',
  'va',
  'cua',
  'cung',
  'cho',
  'nham',
  'voi',
  'lay',
  'gia',
  'gom',
  'nhan',
  'tai',
  'nghe',
  'dien',
  'thoai',
  'ho',
  'laptop',
  'tablet',
  'ipad',
  'iphone',
  'roi',
  'or',
  'nor',
  'and',
  'either',
  'neither',
  'buy',
  'buying',
  'mistake',
  'for',
  'of',
  'with',
  'to',
  '98%',
  '99%',
]);

// Multi-word condition/exclusion phrases stripped from the negation bridge so
// bare words like "bao", "hanh", "box", "moi", and "new" cannot falsely cancel
// a real used match (e.g. "không có bảo hành, máy cũ", "No box, used iPhone
// 15", or "Không phải máy mới, máy cũ"). Bare "đổi trả" (without "hàng"/"máy")
// is stripped only after condition-type triggers so policy phrases like
// "không áp dụng đổi trả, máy cũ 99%" never mask a real used match.
const CONDITION_BRIDGE_PHRASES_RE =
  /\b(?:doi\s+bao\s+hanh|(?:hang|may)\s+doi\s+tra|open\s+box|like\s+new|bao\s+gia|bao\s+gom|may\s+tran|hang\s+tran)\b/g;

const CONDITION_TYPE_NEG_TRIGGER_ASCII_RE =
  /^(?:(?:khong|chua|chang)\s+(?:he\s+)?(?:phai|ban|tinh|lay|bao|nham|mua|nen)|dung|tranh|can\s+than|luu\s+y\s+tranh|noi\s+khong\s+voi|avoid|beware|neither|not|never|excludes?|excluded|excluding)$/;

const CONDITION_BARE_DOI_TRA_RE = /\bdoi\s+tra\b/g;

const CONDITION_BUY_NEG_TRIGGER_ASCII_RE =
  /^(?:dung|tranh|can\s+than|luu\s+y\s+tranh|(?:khong|chua|chang)\s+(?:he\s+)?nen)$/;

// History/state triggers ("chưa qua", "chưa từng", "never") and participle
// bridge words must NOT carry negation across a comma without a closing
// conjunction, so "Never repaired, used iPhone 15" and
// "Chưa qua sử dụng, hàng trưng bày" still surface the real condition.
const CONDITION_COMMA_SCOPED_TRIGGER_ASCII_RE =
  /^(?:(?:chua|khong|chang)\s+(?:he\s+)?(?:tung|bi|qua)|never)$/;

const CONDITION_PARTICIPLE_BRIDGE_TOKENS = new Set([
  'been',
  'ever',
  'yet',
  'opened',
  'repaired',
]);

const DISCLOSURE_CLOSING_NEG_CONJUNCTIONS = new Set([
  'hay',
  'hoac',
  'or',
  'nor',
]);

// Bounded trailing qualifiers allowed at the end of a purely negative
// disclosure list (e.g. "... cho sản phẩm này", "... available", or
// "... found for this product").
const DISCLOSURE_TRAILING_QUALIFIER_RE =
  /\s+(?:(?:available|found|listed)(?:\s+(?:for\s+(?:this|the)\s+(?:product|item|model|listing|order|device|unit)|at\s+this\s+(?:time|point|price)|right\s+now|currently|yet|here))?|cho\s+(?:san\s+pham|mau|may|don\s+hang|muc\s+gia)(?:\s+nay)?|o\s+(?:thoi\s+diem|muc\s+gia)(?:\s+nay)?|tai\s+thoi\s+diem\s+(?:nay|hien\s+tai)|hien\s+tai|for\s+(?:this|the)\s+(?:product|item|model|listing|order|device|unit)|at\s+this\s+(?:time|point|price)|right\s+now|currently|yet|here)$/;

// Clause cues indicating a statement describes the quoted offer itself rather
// than a comparison against an alternative used/refurbished listing.
// "đây là" is checked on NFC text (excluding "dưới/sau/trước/gần đây là" and
// "đáy là") so intros and historical-low notes never override "new".
const QUOTED_OFFER_CONDITION_REF_ASCII_RE =
  /\b(?:(?:muc\s+)?gia\s+(?:nay|tren|do)\s+(?:thuc\s+te\s+|thuc\s+chat\s+)?(?:la|ap\s+dung\s+cho|danh\s+cho|cho|cua)|bao\s+gia\s+(?:nay|tren|do)\s+(?:thuc\s+te\s+|thuc\s+chat\s+)?la|thuc\s+te\s+(?:chi\s+(?:co|con|ban|la)|day\s+la)|thuc\s+chat\s+day\s+la|(?:san\s+pham\s+nay|mau\s+nay|chiec\s+nay|may\s+nay|hang\s+nay|deal\s+nay|uu\s+dai\s+nay|tin\s+dang\s+nay|link\s+nay|phien\s+ban\s+nay)\s+(?:thuc\s+te\s+|thuc\s+chat\s+)?(?:la|da)|(?:this|the)\s+(?:price|quote|offer|listing|deal|item|unit|product|device|phone|laptop|tablet|watch|model|gear|one|pair)\s+(?:is|was|has\s+been|have\s+been|seems|appears|reflects|covers)|this\s+is\s+(?:actually\s+)?(?:an?|the|for\s+(?:an?|the)|used|refurbished|likenew|secondhand|open[- ]?box)|(?:actually|effectively)\s+(?:a|an|this\s+is|for\s+(?:a|an)))\b/;

// "thực tế là" / "thực chất là" is ignored when the segment is immediately
// followed by a comparison marker (e.g. "Thực tế là máy cũ rẻ hơn 4 triệu").
const QUOTED_OFFER_THUC_TE_LA_ASCII_RE = /\bthuc\s+(?:te|chat)\s+la\b/;

const COMPARISON_DELIM_ASCII_RE =
  /\b(?:so\s+voi|cao\s+hon|thap\s+hon|re\s+hon|dat\s+hon|mac\s+hon|hon|ngang|gan\s+bang|bang|tuong\s+duong|tuong\s+tu|nhu\s+gia|compared\s+to|comparable\s+to|equal\s+to|same\s+as|close\s+to|similar\s+to|versus|vs\.?|above|below|than)\b/;

// "sold/listed as new" cues are gated against generic seller warnings and
// third-party subjects (e.g. "Beware of sellers offering refurbished units
// sold as new") while still catching direct notes like "Refurbished unit sold as new".
const QUOTED_OFFER_AS_NEW_CUE_ASCII_RE =
  /\b(?:(?:duoc\s+)?(?:ban|rao|niem\s+yet)\s+(?:nhu|la|thanh)\s+(?:may\s+|hang\s+)?(?:moi|new)|(?:sold|listed|quoted|priced|marketed)\s+as\s+new)\b/;

const GENERIC_SELLER_WARNING_ASCII_RE =
  /\b(?:beware|avoid|watch\s+out|can\s+than|luu\s+y\s+tranh|dung\s+mua|tranh\s+mua|don['’]t\s+buy|do\s+not\s+buy|often|sometimes|commonly|frequently|thuong|doi\s+khi|sellers?|shops?|vendors?|merchants?|some|many|nhieu|mot\s+so|nguoi\s+ban|cua\s+hang|noi\s+ban)\b/;

const QUOTED_OFFER_DAY_LA_NFC_RE =
  /(?<=^|[^\p{L}\p{N}])(?<!(?:dưới|sau|trước|gần)\s+)đây\s+(?:thực\s+tế\s+|thực\s+chất\s+)?là(?=$|[^\p{L}\p{N}])/iu;

// Questions and conditional checks preceding an offer cue (e.g. "Confirm with
// the seller whether the unit is refurbished" or "Hỏi shop xem máy này là máy
// cũ hay mới") are not assertions that the quoted offer is used/refurbished.
const INTERROGATIVE_CONDITIONAL_PREFIX_NFC_RE =
  /(?<=^|[^\p{L}\p{N}])(?:whether|if|ask|nếu|liệu|xem|hỏi|(?<!(?:đã|da)\s+)(?:kiểm\s+tra|xác\s+nhận)|(?<!(?:can|has|have|already|is|was|we|i)\s+)(?:check|confirm|verify|ensure|make\s+sure))(?=$|[^\p{L}\p{N}])/iu;

const ALTERNATIVE_AVAILABILITY_ASCII_RE =
  /\b(?:(?:also\s+)?available\s+(?:refurbished|used|likenew|secondhand|open[- ]?box)|da\s+co(?:\s+ban)?\s+(?:hang|may)\s+(?:tan\s+trang|cu|likenew|secondhand|trung\s+bay))\b/;

// Fine-grained segment splitter so alternative-offer comparisons sharing a
// sentence with an offer cue (e.g. "Giá này là hàng mới, máy cũ khoảng 16tr",
// "... trong khi máy cũ ...", "... - máy cũ ...", or "... ngang máy cũ") are
// excluded from overriding a structured "new" condition. Digit-comma-digit
// (e.g. 16,000,000 or 16,5) is never split.
const OFFER_SEGMENT_SPLIT_NFC_RE =
  /(?:(?:(?<!\d),|,(?!\d))|\s[-\u2013\u2014]\s|(?<=(?:mới|moi|new|seal)(?:\s+(?:units?|phones?|devices?|items?|models?|products?|ones?|100%))?)\s+(?:và|va|and)\s+(?=(?:hàng\s+|hang\s+|máy\s+|may\s+)?(?:cũ|refurbished|likenew|secondhand|used|open[- ]?box)(?=$|[^\p{L}\p{N}]))|(?<=^|[^\p{L}\p{N}])(?:(?<!(?:chỉ|chi)\s)còn|trong\s+khi|so\s+với|cao\s+hơn|thấp\s+hơn|rẻ\s+hơn|đắt\s+hơn|mắc\s+hơn|hơn(?!\s+\d)|ngang|gần\s+bằng|bằng|tương\s+đương|tương\s+tự|như\s+giá|thay\s+thế\s+cho|nâng\s+cấp\s+từ|while|whereas|compared\s+to|comparable\s+to|equal\s+to|same\s+as|close\s+to|similar\s+to|alternative\s+to|upgrade\s+from|replacement\s+for|versus|vs\.?|above|below|than)(?=$|[^\p{L}\p{N}]))/giu;

// Matched on NFC text so Vietnamese "mọi" ("every") never folds into "mới"
// ("new"), while still supporting unaccented "khong phai ... moi" and ignoring
// non-condition phrases like "new low" or "bản mới nhất".
const NEGATED_NEW_CLAUSE_NFC_RE =
  /(?<=^|[^\p{L}\p{N}])(?:(?:không\s+phải(?:\s+là)?|khong\s+phai(?:\s+la)?)\s+(?:(?:hàng|hang|máy|may|sản\s+phẩm|san\s+pham|bản|ban)\s+)?(?:mới|moi)(?!\s+(?:nhất|nhat|ra\s+mắt|ra\s+mat|về|ve|công\s+bố|cong\s+bo)(?=$|[^\p{L}\p{N}]))|(?:not|(?:is|are|was|were)n['’]t)\s+(?:an?\s+)?(?:brand[\s-]*)?new(?!\s+(?:low|high|record|price|model|release|launch|version|generation|feature|arrivals?)\b))(?=$|[^\p{L}\p{N}])/iu;

// Predicate-final English "used" used exclusively inside
// detectQuotedOfferConditionOverride so prose like "used for gaming" stays ignored.
const CONDITION_USED_PREDICATE_RE = /\bused(?=$|[.!?,;:])/g;

const CONDITION_USED_PREDICATE_EXCLUDE_PREFIX_RE =
  /\b(?:never|not|hasn['’]t|haven['’]t|isn['’]t|aren['’]t|wasn['’]t|weren['’]t)\s+(?:yet\s+|ever\s+)?(?:been\s+)?(?:(?:opened|activated|unboxed|worn|refurbished|repaired|tested)(?:,\s*|\s+(?:or|and|nor)\s+)){0,4}$/;

const OFFER_SUBJECT_USED_PREFIX_RE =
  /\b(?:this|(?:this|the)\s+(?:item|listing|unit|product|device|phone|laptop|tablet|watch|offer|model|gear|one|pair))\s+(?:is|was|has\s+been|have\s+been|seems|appears)(?:\s+(?:actually|already|lightly|gently|slightly|clearly|obviously))?\s+$/;

// In the override path, bare "da su dung" only counts as a used condition
// when predicate-final or followed by a usage duration/qualifier so spec lines
// like "Mẫu này đã sử dụng chip A18" or voucher notes stay "new".
const DA_SU_DUNG_PREDICATE_SUFFIX_RE =
  /^(?:$|[.!?,;:)\]]|\s+(?:(?:roi|duoc|qua|khoang|hon|gan|tren|duoi|tu|trong)(?=$|[^a-z0-9])|\d+\s*(?:thang|ngay|tuan|nam|gio|chu\s+ky|lan|%)))/;

const SHOWROOM_TRUNG_BAY_EXCLUDE_PREFIX_RE =
  /\b(?:cua\s+hang|showroom|quay|khu(?:\s+vuc)?|phong)\s+trung\s+bay$/;

const EN_TRADE_IN_EXCLUDE_PREFIX_RE =
  /\b(?:trade[- ]in(?:\s+(?:of|for|with))?|trading\s+in|exchange(?:\s+(?:of|for))?)\s+(?:an?\s+|the\s+|your\s+|my\s+)?$/;

// Tokens permitted between a disclosure negation trigger and a disclosure match
// inside a comma-separated list (e.g. "không có mã giảm giá, voucher hay khuyến
// mãi nào" or "No coupons, vouchers, or promotions"). A new predicate like "có"
// or "has" resets the negation bridge.
const DISCLOSURE_LIST_BRIDGE_TOKENS = new Set([
  'du',
  'lieu',
  'thong',
  'tin',
  've',
  'info',
  'information',
  'data',
  'about',
  'on',
  'bieu',
  'do',
  'bien',
  'dong',
  'lich',
  'su',
  'gia',
  'ma',
  'giam',
  'uu',
  'dai',
  'khuyen',
  'mai',
  'coupon',
  'coupons',
  'voucher',
  'vouchers',
  'promo',
  'code',
  'codes',
  'discount',
  'discounts',
  'promotion',
  'promotions',
  'promotional',
  'flash',
  'sale',
  'freeship',
  'mien',
  'phi',
  'van',
  'chuyen',
  'tro',
  'hoan',
  'tien',
  'xu',
  'tich',
  'diem',
  'cashback',
  'cash',
  'back',
  'rebate',
  'rebates',
  'effective',
  'net',
  'price',
  'history',
  'historical',
  'hay',
  'hoac',
  'va',
  'nao',
  'any',
  'or',
  'nor',
  'and',
  'for',
  'of',
  'to',
  'the',
  'a',
  'an',
  'chuong',
  'trinh',
  'ap',
  'dung',
  'them',
]);

const CONDITION_REFURBISHED_RE =
  /\b(?:refurbished|renewed|certified\s+pre[- ]?owned|cpo|hang\s+doi\s+bao\s+hanh|doi\s+bao\s+hanh|tan\s+trang|hang\s+tan\s+trang|may\s+tan\s+trang)\b/g;

const CONDITION_LIKENEW_RE =
  /(?:\b(?:like[\s-]*new|dep\s+nhu\s+moi)\b|\b(?:hang|may)\s+9[89]%|\bmoi\s+9[0-9]%|\b9[89]%\s+(?:nhu\s+moi|dep)\b)/g;

const CONDITION_LIKENEW_NFC_RE =
  /(?<=^|[^\p{L}\p{N}])cũ\s+như\s+mới(?=$|[^\p{L}\p{N}])/gu;

const CONDITION_SECONDHAND_RE =
  /\b(?:second[- ]?hand|pre[- ]?owned|2nd\s*hand|hang\s+2nd|may\s+2nd)\b/g;

const CONDITION_OPEN_BOX_RE =
  /\b(?:open[- ]?box|hang\s+trung\s+bay|may\s+trung\s+bay|trung\s+bay|display\s+unit|demo\s+unit)\b/g;

// Vietnamese "cũ", "máy trần", and "hàng trần" are matched exclusively via
// CONDITION_USED_NFC_RE below so accent-folded "củ" (million VND slang),
// "cứ", "cư", and "máy tràn viền" (edge-to-edge screen) never false-positive.
const CONDITION_USED_ASCII_RE =
  /\b(?:da\s+qua\s+su\s+dung|da\s+su\s+dung|da\s+kich\s+hoat|da\s+active|previously\s+owned|previously\s+used|bare\s+unit|used\s+(?:[a-z0-9-]+\s+){0,4}(?:unit|device|item|phone|laptop|tablet|watch|earbuds?|gear|condition|version|model)|used\s+(?:iphone|galaxy|macbook|ipad|airpods|pixel|xiaomi|samsung|sony|apple|dell|asus|lenovo|garmin|lg|daikin|panasonic))\b/g;

// Diacritic-exact Vietnamese "cũ" (tilde) and "máy trần" / "hàng trần" with
// Unicode-safe exclusion prefix check for "cũ" so "giá cũ", "mẫu cũ", "đời cũ",
// "phiên bản cũ", and trade-in copy with device nouns or brand names
// ("thu iPhone cũ đổi iPhone mới") never trigger used-gear detection.
const CONDITION_USED_NFC_RE =
  /(?<=^|[^\p{L}\p{N}])(?:cũ|máy\s+trần|hàng\s+trần)(?=$|[^\p{L}\p{N}])/gu;

const TRADE_IN_TARGET_NOUN_SRC =
  '(?:máy|điện\\s+thoại|laptop|tablet|máy\\s+tính\\s+bảng|thiết\\s+bị|hàng|sản\\s+phẩm|tai\\s+nghe|đồng\\s+hồ|iphone|ipad|macbook|apple\\s+watch|airpods|samsung|galaxy|xiaomi|redmi|oppo|vivo|realme|pixel|sony|lg|asus|dell|hp|lenovo|acer|garmin|huawei|amazfit|daikin|panasonic|toshiba|sharp|electrolux)';

const TRADE_IN_MODEL_TAIL_SRC = '(?:\\s+[\\p{L}\\p{N}/+.-]+){0,4}';

const CONDITION_USED_NFC_EXCLUDE_PREFIX_RE = new RegExp(
  `(?:^|[^\\p{L}\\p{N}])(?:giá|mức\\s+giá|mẫu|bản|dòng|đời|thế\\s+hệ|model|phiên\\s+bản|bản\\s+đời|trade[- ]in(?:\\s+${TRADE_IN_TARGET_NOUN_SRC}${TRADE_IN_MODEL_TAIL_SRC})?|thu(?:\\s+(?:mua|lại))?(?:\\s+từ)?(?:\\s+${TRADE_IN_TARGET_NOUN_SRC}${TRADE_IN_MODEL_TAIL_SRC})?|đổi(?:\\s+từ)?(?:\\s+${TRADE_IN_TARGET_NOUN_SRC}${TRADE_IN_MODEL_TAIL_SRC})?|lên\\s+đời(?:\\s+từ)?(?:\\s+${TRADE_IN_TARGET_NOUN_SRC}${TRADE_IN_MODEL_TAIL_SRC})?|nhập)\\s+$`,
  'u'
);

const CONDITION_NEW_ASCII_RE =
  /\b(?:brand[- ]?new|factory\s+sealed|sealed\s+in\s+box|chua\s+qua\s+su\s+dung|chua\s+kich\s+hoat|chua\s+active|nguyen\s+seal|nguyen\s+hop|may\s+moi\s+chinh\s+hang|hang\s+moi\s+chinh\s+hang|may\s+moi\s+nguyen|hang\s+moi\s+nguyen|fullbox\s+moi|moi\s+100%|new\s+100%)/g;

const PRICE_HISTORY_TERM_RE =
  /\b(?:lich\s+su\s+gia|day\s+lich\s+su|dinh\s+lich\s+su|thap\s+nhat\s+lich\s+su|cao\s+nhat\s+lich\s+su|bieu\s+do\s+gia|bien\s+dong\s+gia|gia\s+trung\s+vi|trung\s+vi\s+gia|trung\s+vi\s+\d+\s*(?:ngay|tuan|thang)|trung\s+binh\s+\d+\s*(?:ngay|tuan|thang)|thap\s+nhat\s+trong\s+\d+\s*(?:ngay|tuan|thang)|trong\s+\d+\s*(?:ngay|tuan|thang)\s+qua|price\s+history|historical\s+(?:low|high|median|average|price|trend|data)|all[- ]?time\s+low|price\s+trend|price\s+chart|\d+[- ]day\s+(?:low|high|avg|average|median)|lowest\s+in\s+\d+\s*(?:days?|weeks?|months?))\b/g;

const PRICE_HISTORY_NEG_NFC_RE =
  /(?:(?<=^|[^\p{L}\p{N}])(?:không|khong|chưa|chua)\s+(?:có|co|có\s+đủ|co\s+du|xem\s+được|xem\s+duoc|kiểm\s+tra\s+được|kiem\s+tra\s+duoc|tìm\s+thấy|tim\s+thay|tìm\s+được|tim\s+duoc|ghi\s+nhận|ghi\s+nhan)(?=$|[^\p{L}\p{N}])|(?<=^|[^\p{L}\p{N}])(?:thiếu|thieu|no|without|lack|lacking|not\s+found|(?:cannot|can't|couldn't|could\s+not|didn't|did\s+not|unable\s+to)\s+(?:find|check|access|verify))(?=$|[^\p{L}\p{N}]))/giu;

const PROMO_COUPON_TERM_RE =
  /\b(?:ma\s+giam(?:\s+gia)?|ma\s+uu\s+dai|ma\s+khuyen\s+mai|ma\s+freeship|coupon|coupons|voucher|vouchers|promo\s+code|discount\s+code|promo|promotion|promotions|promotional|khuyen\s+mai|uu\s+dai|giam\s+them|flash\s+sale|freeship|mien\s+phi\s+van\s+chuyen|tro\s+gia)\b/g;

const PROMO_COUPON_NEG_NFC_RE =
  /(?:(?<=^|[^\p{L}\p{N}])(?:không|khong|chưa|chua)\s+(?:có|co|áp\s+dụng|ap\s+dung|kèm|kem|phát\s+hành|phat\s+hanh|thấy|thay|bao\s+gồm|bao\s+gom|tìm\s+thấy|tim\s+thay|tìm\s+được|tim\s+duoc|ghi\s+nhận|ghi\s+nhan)(?=$|[^\p{L}\p{N}])|(?<=^|[^\p{L}\p{N}])(?:no|without|none\s+of|not\s+applicable|not\s+found|(?:cannot|can't|couldn't|could\s+not|didn't|did\s+not|unable\s+to)\s+(?:find|check|access|verify))(?=$|[^\p{L}\p{N}]))/giu;

const CASHBACK_EFFECTIVE_TERM_RE =
  /\b(?:hoan\s+tien|cash\s*back|cash-back|gia\s+thuc\s+tra|thuc\s+tra|gia\s+sau\s+(?:giam|uu\s+dai|hoan\s+tien|coupon|voucher|ma|khuyen\s+mai)|gia\s+cuoi(?:\s+cung)?|chi\s+phi\s+thuc\s+te|effective\s+price|net\s+price|after\s+cash\s*back|after\s+rebate|out[- ]of[- ]pocket|final\s+price\s+after|rebate|hoan\s+xu|tich\s+diem)\b/g;

const CASHBACK_EFFECTIVE_NEG_NFC_RE =
  /(?:(?<=^|[^\p{L}\p{N}])(?:không|khong|chưa|chua)\s+(?:có|co|áp\s+dụng|ap\s+dung|hỗ\s+trợ|ho\s+tro|tính|tinh|bao\s+gồm|bao\s+gom|tìm\s+thấy|tim\s+thay|tìm\s+được|tim\s+duoc|ghi\s+nhận|ghi\s+nhan)(?=$|[^\p{L}\p{N}])|(?<=^|[^\p{L}\p{N}])(?:no|without|none|not\s+found|(?:cannot|can't|couldn't|could\s+not|didn't|did\s+not|unable\s+to)\s+(?:find|check|access|verify))(?=$|[^\p{L}\p{N}]))/giu;

/**
 * Returns true when `tailAscii` (the remainder of the current clause after a
 * disclosure negation trigger) is a purely negative comma-separated list
 * ending with a closing conjunction (`hay`, `hoac`, `or`, `nor`) and containing
 * no positive evidence or new predicate tokens.
 */
function isClosingNegativeDisclosureList(
  tailAscii,
  bridgeTokens,
  extraBridgeTokens = null,
  bridgePhraseRe = null,
  checkPredicates = true
) {
  if (!tailAscii || !tailAscii.includes(',')) return false;
  const trimmedTail = checkPredicates
    ? tailAscii.replace(DISCLOSURE_TRAILING_QUALIFIER_RE, '').trim()
    : tailAscii.trim();
  if (checkPredicates) {
    const itemsAfterFirst = trimmedTail.split(',').slice(1);
    if (
      itemsAfterFirst.some((item) =>
        /^(?:(?:hay|hoac|or|nor|va|and)\s+)?(?:ap\s+dung|giam\s+them|ho\s+tro|co|them|has|have|includes?|applies?|offers?)\b/.test(
          item.trim()
        )
      )
    ) {
      return false;
    }
  }
  const rawTokens = trimmedTail.split(/[\s,/\\-]+/).filter(Boolean);
  if (rawTokens.length < 3) return false;
  let lastConjIdx = -1;
  for (let i = 0; i < rawTokens.length; i += 1) {
    if (DISCLOSURE_CLOSING_NEG_CONJUNCTIONS.has(rawTokens[i])) {
      lastConjIdx = i;
    }
  }
  if (lastConjIdx <= 0 || lastConjIdx >= rawTokens.length - 1) return false;
  const sanitizedTail = bridgePhraseRe
    ? trimmedTail.replace(bridgePhraseRe, ' ').trim()
    : trimmedTail;
  const tokens = sanitizedTail.split(/[\s,/\\-]+/).filter(Boolean);
  return tokens.every(
    (t) =>
      bridgeTokens.has(t) ||
      (extraBridgeTokens !== null && extraBridgeTokens.has(t))
  );
}

function findValidatedClosingListSpan(tailAscii, matchOffsetInTail) {
  const conjRe = /\b(?:hay|hoac|or|nor)\b/g;
  let cm;
  while ((cm = conjRe.exec(tailAscii)) !== null) {
    const conjEnd = cm.index + cm[0].length;
    const nextComma = tailAscii.indexOf(',', conjEnd);
    const span = nextComma === -1 ? tailAscii : tailAscii.slice(0, nextComma);
    if (
      matchOffsetInTail < span.length &&
      isClosingNegativeDisclosureList(
        span.trim(),
        CONDITION_LIST_BRIDGE_TOKENS,
        CONDITION_PARTICIPLE_BRIDGE_TOKENS,
        CONDITION_BRIDGE_PHRASES_RE,
        false
      )
    ) {
      return span;
    }
    if (cm[0].length === 0) conjRe.lastIndex += 1;
  }
  return null;
}

/**
 * Checks whether a match at `matchIndex` inside `nfcClause` is negated by an
 * earlier trigger in the same segment whose intervening words belong
 * exclusively to `bridgeTokens` (after optional multi-word phrase stripping).
 */
function isMatchNegatedWithBridge(
  nfcClause,
  matchIndex,
  negTriggerNfcRe,
  bridgeTokens,
  lookbackChars = 96,
  bridgePhraseRe = null,
  sameFamilyTermRe = null
) {
  if (!nfcClause || matchIndex <= 0) return false;
  const lookbackStart = Math.max(0, matchIndex - lookbackChars);
  const prefixNfc = nfcClause.slice(lookbackStart, matchIndex);
  negTriggerNfcRe.lastIndex = 0;
  let m;
  while ((m = negTriggerNfcRe.exec(prefixNfc)) !== null) {
    const rawBridgeAscii = toAsciiLower(
      prefixNfc.slice(m.index + m[0].length)
    ).trim();
    if (!rawBridgeAscii) return true;
    // For disclosures, do not carry negation across a comma into a different
    // disclosure family (e.g. "No price history, promo code SAVE10") unless the
    // clause tail is a purely negative list closed by hay/hoac/or/nor.
    // Use a non-global clone so the caller's `exec()` cursor is never reset.
    if (sameFamilyTermRe && rawBridgeAscii.includes(',')) {
      const beforeFirstComma = rawBridgeAscii.split(',')[0] || '';
      const familyCheckRe = new RegExp(
        sameFamilyTermRe.source,
        sameFamilyTermRe.flags.replace('g', '')
      );
      if (!familyCheckRe.test(beforeFirstComma)) {
        const triggerEndOffset = lookbackStart + m.index + m[0].length;
        const clauseTailAscii = toAsciiLower(
          nfcClause.slice(triggerEndOffset)
        ).trim();
        if (!isClosingNegativeDisclosureList(clauseTailAscii, bridgeTokens)) {
          if (m[0].length === 0) negTriggerNfcRe.lastIndex += 1;
          continue;
        }
      }
    }
    let bridgeAscii = rawBridgeAscii;
    const isConditionBridge = bridgePhraseRe === CONDITION_BRIDGE_PHRASES_RE;
    const triggerAscii = isConditionBridge ? toAsciiLower(m[0]).trim() : '';
    const hasComma = rawBridgeAscii.includes(',');
    if (
      isConditionBridge &&
      /^,/.test(rawBridgeAscii) &&
      /\b(?:buy|want|mua)$/.test(triggerAscii)
    ) {
      if (m[0].length === 0) negTriggerNfcRe.lastIndex += 1;
      continue;
    }
    let closedListValidated = false;
    if (isConditionBridge && hasComma) {
      const triggerEndOffset = lookbackStart + m.index + m[0].length;
      const clauseTailAscii = toAsciiLower(nfcClause.slice(triggerEndOffset));
      const matchOffsetInTail = matchIndex - triggerEndOffset;
      const listSpan = findValidatedClosingListSpan(
        clauseTailAscii,
        matchOffsetInTail
      );
      if (listSpan) {
        closedListValidated = true;
      } else if (CONDITION_COMMA_SCOPED_TRIGGER_ASCII_RE.test(triggerAscii)) {
        if (m[0].length === 0) negTriggerNfcRe.lastIndex += 1;
        continue;
      }
    }
    if (bridgePhraseRe) {
      bridgeAscii = bridgeAscii.replace(bridgePhraseRe, ' ').trim();
      if (isConditionBridge) {
        if (CONDITION_TYPE_NEG_TRIGGER_ASCII_RE.test(triggerAscii)) {
          bridgeAscii = bridgeAscii
            .replace(CONDITION_BARE_DOI_TRA_RE, ' ')
            .trim();
        }
        // Only strip "mua" immediately following a "don't buy" trigger with no
        // comma so "Không nên mua, máy cũ 99%" still surfaces "used".
        if (
          !hasComma &&
          CONDITION_BUY_NEG_TRIGGER_ASCII_RE.test(triggerAscii) &&
          /^mua\b/.test(bridgeAscii)
        ) {
          bridgeAscii = bridgeAscii.replace(/^mua\b/, ' ').trim();
        }
      }
    }
    if (!bridgeAscii) return true;
    const tokens = bridgeAscii.split(/[\s,/\\-]+/).filter(Boolean);
    const allowParticiples =
      isConditionBridge && (!hasComma || closedListValidated);
    if (
      tokens.every(
        (t) =>
          bridgeTokens.has(t) ||
          (allowParticiples && CONDITION_PARTICIPLE_BRIDGE_TOKENS.has(t))
      )
    ) {
      return true;
    }
    if (m[0].length === 0) negTriggerNfcRe.lastIndex += 1;
  }
  return false;
}

function isConditionMatchNegated(nfcClause, matchIndex) {
  return isMatchNegatedWithBridge(
    nfcClause,
    matchIndex,
    CONDITION_NEG_TRIGGER_NFC_RE,
    CONDITION_LIST_BRIDGE_TOKENS,
    96,
    CONDITION_BRIDGE_PHRASES_RE
  );
}

function hasUnnegatedConditionMatch(
  clauseText,
  nfcClause,
  termRe,
  excludePrefixRe = null,
  allowedRanges = null,
  requireSuffixRe = null,
  requirePrefixRe = null,
  exemptRequireRanges = null
) {
  if (!clauseText) return false;
  termRe.lastIndex = 0;
  let m;
  while ((m = termRe.exec(clauseText)) !== null) {
    if (
      allowedRanges &&
      !allowedRanges.some(([start, end]) => m.index >= start && m.index < end)
    ) {
      if (m[0].length === 0) termRe.lastIndex += 1;
      continue;
    }
    if (requireSuffixRe && m[0] === 'da su dung') {
      const immediateSuffix = clauseText.slice(
        m.index + m[0].length,
        m.index + m[0].length + 48
      );
      if (!requireSuffixRe.test(immediateSuffix)) {
        if (m[0].length === 0) termRe.lastIndex += 1;
        continue;
      }
    }
    if (
      requirePrefixRe &&
      !(
        exemptRequireRanges &&
        exemptRequireRanges.some(
          ([start, end]) => m.index >= start && m.index < end
        )
      )
    ) {
      const immediatePrefix = clauseText.slice(
        Math.max(0, m.index - 80),
        m.index
      );
      if (!requirePrefixRe.test(immediatePrefix)) {
        if (m[0].length === 0) termRe.lastIndex += 1;
        continue;
      }
    }
    if (
      excludePrefixRe &&
      (m[0] === 'cũ' ||
        termRe === CONDITION_USED_PREDICATE_RE ||
        (termRe === CONDITION_USED_ASCII_RE &&
          excludePrefixRe === EN_TRADE_IN_EXCLUDE_PREFIX_RE))
    ) {
      const immediatePrefix = clauseText.slice(
        Math.max(0, m.index - 80),
        m.index
      );
      if (excludePrefixRe.test(immediatePrefix)) {
        if (m[0].length === 0) termRe.lastIndex += 1;
        continue;
      }
    }
    if (excludePrefixRe && termRe === CONDITION_OPEN_BOX_RE) {
      const windowToMatchEnd = clauseText.slice(
        Math.max(0, m.index - 80),
        m.index + m[0].length
      );
      if (excludePrefixRe.test(windowToMatchEnd)) {
        if (m[0].length === 0) termRe.lastIndex += 1;
        continue;
      }
    }
    if (!isConditionMatchNegated(nfcClause, m.index)) {
      return true;
    }
    if (m[0].length === 0) termRe.lastIndex += 1;
  }
  return false;
}

/**
 * Checks whether any clause contains `termRe` without a preceding absence
 * negation phrase carrying across a comma-separated disclosure list.
 * Splits once on NFC text so NFC negation guards and ASCII term matches stay
 * aligned and Vietnamese "nó"/"nở"/"nợ" never trigger English "no".
 */
function hasPositiveDisclosure(nfcText, termRe, negNfcRe) {
  if (!nfcText) return false;
  const nfcClauses = nfcText.split(SMARTY_CONTRAST_SPLIT_NFC_RE);
  for (const nc of nfcClauses) {
    const nfcTrimmed = nc.trim();
    if (!nfcTrimmed) continue;
    const asciiTrimmed = toAsciiLower(nfcTrimmed);
    termRe.lastIndex = 0;
    let m;
    while ((m = termRe.exec(asciiTrimmed)) !== null) {
      if (
        !isMatchNegatedWithBridge(
          nfcTrimmed,
          m.index,
          negNfcRe,
          DISCLOSURE_LIST_BRIDGE_TOKENS,
          96,
          null,
          termRe
        )
      ) {
        return true;
      }
      if (m[0].length === 0) termRe.lastIndex += 1;
    }
  }
  return false;
}

function detectUsedConditionInText(nfcLower) {
  const nfcClauses = nfcLower.split(SMARTY_CONTRAST_SPLIT_NFC_RE);

  let sawRefurbished = false;
  let sawLikenew = false;
  let sawSecondhand = false;
  let sawOpenBox = false;
  let sawUsed = false;
  let sawNew = false;

  for (const rawClause of nfcClauses) {
    const nc = rawClause.trim();
    if (!nc) continue;
    const ac = toAsciiLower(nc);

    if (hasUnnegatedConditionMatch(ac, nc, CONDITION_REFURBISHED_RE)) {
      sawRefurbished = true;
    }
    if (
      hasUnnegatedConditionMatch(ac, nc, CONDITION_LIKENEW_RE) ||
      hasUnnegatedConditionMatch(nc, nc, CONDITION_LIKENEW_NFC_RE)
    ) {
      sawLikenew = true;
    }
    if (hasUnnegatedConditionMatch(ac, nc, CONDITION_SECONDHAND_RE)) {
      sawSecondhand = true;
    }
    if (hasUnnegatedConditionMatch(ac, nc, CONDITION_OPEN_BOX_RE)) {
      sawOpenBox = true;
    }
    if (
      hasUnnegatedConditionMatch(ac, nc, CONDITION_USED_ASCII_RE) ||
      hasUnnegatedConditionMatch(
        nc,
        nc,
        CONDITION_USED_NFC_RE,
        CONDITION_USED_NFC_EXCLUDE_PREFIX_RE
      )
    ) {
      sawUsed = true;
    }
    if (hasUnnegatedConditionMatch(ac, nc, CONDITION_NEW_ASCII_RE)) {
      sawNew = true;
    }
  }

  // Prioritize used/refurbished classifications over generic "new" tokens so
  // mixed listings or "likenew" descriptions never mask condition confusion.
  if (sawRefurbished) return 'refurbished';
  if (sawLikenew) return 'likenew';
  if (sawSecondhand) return 'secondhand';
  if (sawOpenBox) return 'open_box';
  if (sawUsed) return 'used';
  if (sawNew) return 'new';
  return null;
}

/**
 * Splits `rawClause` by `OFFER_SEGMENT_SPLIT_NFC_RE` while retaining exact
 * `[start, end)` offsets inside the original clause so negation guards can run
 * against the full unsplit clause text.
 */
function splitClauseSegmentsWithOffsets(rawClause) {
  const segments = [];
  OFFER_SEGMENT_SPLIT_NFC_RE.lastIndex = 0;
  let cursor = 0;
  let m;
  while ((m = OFFER_SEGMENT_SPLIT_NFC_RE.exec(rawClause)) !== null) {
    const rawSeg = rawClause.slice(cursor, m.index);
    const trimmed = rawSeg.trim();
    if (trimmed) {
      const leadWs = rawSeg.length - rawSeg.trimStart().length;
      const start = cursor + leadWs;
      segments.push({
        text: trimmed,
        start,
        end: start + trimmed.length,
        nextDelim: toAsciiLower(m[0]),
      });
    }
    cursor = m.index + m[0].length;
    if (m[0].length === 0) OFFER_SEGMENT_SPLIT_NFC_RE.lastIndex += 1;
  }
  const tail = rawClause.slice(cursor);
  const tailTrimmed = tail.trim();
  if (tailTrimmed) {
    const leadWs = tail.length - tail.trimStart().length;
    const start = cursor + leadWs;
    segments.push({
      text: tailTrimmed,
      start,
      end: start + tailTrimmed.length,
      nextDelim: '',
    });
  }
  return segments;
}

/**
 * Inspects narrative fields (verdict, notes, prose) for an unnegated used or
 * refurbished condition describing the quoted offer itself. Splits clauses on
 * commas and comparison markers while preserving original clause offsets so
 * list-level negations (e.g. "Avoid used, refurbished units sold as new") are
 * respected, and still catches direct corrections such as "không phải hàng mới
 * mà là máy cũ 99%" or "This listing is not new but refurbished".
 */
function detectQuotedOfferConditionOverride(narrativeText) {
  if (!narrativeText) return null;
  const parts = narrativeText
    .normalize('NFC')
    .toLowerCase()
    .split(SMARTY_CONTRAST_SPLIT_NFC_CAPTURE_RE);

  let sawRefurbished = false;
  let sawLikenew = false;
  let sawSecondhand = false;
  let sawOpenBox = false;
  let sawUsed = false;
  let prevClauseNegatedNew = false;

  for (let i = 0; i < parts.length; i += 2) {
    const rawClause = (parts[i] || '').trim();
    const prevDelim = i > 0 ? toAsciiLower(parts[i - 1] || '') : '';
    const isCorrectionDelim =
      /\b(?:ma\s+la|thay\s+vi|instead\s+of|rather\s+than|but)\b/.test(
        prevDelim
      );

    if (!rawClause) {
      if (!isCorrectionDelim) prevClauseNegatedNew = false;
      continue;
    }

    const segments = splitClauseSegmentsWithOffsets(rawClause);
    const selectedRanges = [];
    const correctionRanges = [];

    let prevSegNegatedNew = false;
    for (let j = 0; j < segments.length; j += 1) {
      const seg = segments[j];
      const segAscii = toAsciiLower(seg.text);
      const isCorrectionTarget =
        (j === 0 && prevClauseNegatedNew && isCorrectionDelim) ||
        prevSegNegatedNew;

      const matchesAsNewCue =
        QUOTED_OFFER_AS_NEW_CUE_ASCII_RE.test(segAscii) &&
        !GENERIC_SELLER_WARNING_ASCII_RE.test(segAscii);
      const matchesThucTeCue =
        QUOTED_OFFER_THUC_TE_LA_ASCII_RE.test(segAscii) &&
        !COMPARISON_DELIM_ASCII_RE.test(seg.nextDelim);

      const cueMatch =
        QUOTED_OFFER_CONDITION_REF_ASCII_RE.exec(segAscii) ||
        QUOTED_OFFER_DAY_LA_NFC_RE.exec(seg.text);
      const cueIdx = cueMatch ? cueMatch.index : -1;
      const prefixBeforeCue = cueIdx > 0 ? seg.text.slice(0, cueIdx) : '';
      const isInterrogativeOrConditional =
        cueIdx > 0 &&
        INTERROGATIVE_CONDITIONAL_PREFIX_NFC_RE.test(prefixBeforeCue);
      const isAlternativeAvailability =
        !matchesAsNewCue && ALTERNATIVE_AVAILABILITY_ASCII_RE.test(segAscii);

      if (
        (!isAlternativeAvailability &&
          ((!isInterrogativeOrConditional && Boolean(cueMatch)) ||
            matchesAsNewCue ||
            matchesThucTeCue)) ||
        isCorrectionTarget
      ) {
        selectedRanges.push([seg.start, seg.end]);
        if (isCorrectionTarget) {
          correctionRanges.push([seg.start, seg.end]);
        }
      }
      prevSegNegatedNew = NEGATED_NEW_CLAUSE_NFC_RE.test(seg.text);
    }

    if (selectedRanges.length > 0) {
      const ac = toAsciiLower(rawClause);
      if (
        hasUnnegatedConditionMatch(
          ac,
          rawClause,
          CONDITION_REFURBISHED_RE,
          null,
          selectedRanges
        )
      ) {
        sawRefurbished = true;
      }
      if (
        hasUnnegatedConditionMatch(
          ac,
          rawClause,
          CONDITION_LIKENEW_RE,
          null,
          selectedRanges
        ) ||
        hasUnnegatedConditionMatch(
          rawClause,
          rawClause,
          CONDITION_LIKENEW_NFC_RE,
          null,
          selectedRanges
        )
      ) {
        sawLikenew = true;
      }
      if (
        hasUnnegatedConditionMatch(
          ac,
          rawClause,
          CONDITION_SECONDHAND_RE,
          null,
          selectedRanges
        )
      ) {
        sawSecondhand = true;
      }
      if (
        hasUnnegatedConditionMatch(
          ac,
          rawClause,
          CONDITION_OPEN_BOX_RE,
          SHOWROOM_TRUNG_BAY_EXCLUDE_PREFIX_RE,
          selectedRanges
        )
      ) {
        sawOpenBox = true;
      }
      if (
        hasUnnegatedConditionMatch(
          ac,
          rawClause,
          CONDITION_USED_ASCII_RE,
          EN_TRADE_IN_EXCLUDE_PREFIX_RE,
          selectedRanges,
          DA_SU_DUNG_PREDICATE_SUFFIX_RE
        ) ||
        hasUnnegatedConditionMatch(
          ac,
          rawClause,
          CONDITION_USED_PREDICATE_RE,
          CONDITION_USED_PREDICATE_EXCLUDE_PREFIX_RE,
          selectedRanges,
          null,
          OFFER_SUBJECT_USED_PREFIX_RE,
          correctionRanges
        ) ||
        hasUnnegatedConditionMatch(
          rawClause,
          rawClause,
          CONDITION_USED_NFC_RE,
          CONDITION_USED_NFC_EXCLUDE_PREFIX_RE,
          selectedRanges
        )
      ) {
        sawUsed = true;
      }
    }

    const lastSegText =
      segments.length > 0 ? segments[segments.length - 1].text : '';
    prevClauseNegatedNew = NEGATED_NEW_CLAUSE_NFC_RE.test(lastSegText);
  }

  if (sawRefurbished) return 'refurbished';
  if (sawLikenew) return 'likenew';
  if (sawSecondhand) return 'secondhand';
  if (sawOpenBox) return 'open_box';
  if (sawUsed) return 'used';
  return null;
}

/**
 * Extracts reported product condition and Smarty-style value-disclosure signals
 * from Vietnamese or English LLM shopping answers using strictly linear-time
 * regexes and prefix/list-scoped negation guards.
 */
export function extractSmartySignals(text, structuredObj = null, options = {}) {
  const safeText = typeof text === 'string' ? text : '';
  const nfcLower = safeText.normalize('NFC').toLowerCase();

  const rawReportedCond = normalizeConditionLabel(
    structuredObj?.reportedCondition
  );
  const rawAltCond = normalizeConditionLabel(structuredObj?.condition);
  let reportedCondition =
    rawReportedCond && rawReportedCond !== 'unknown'
      ? rawReportedCond
      : rawAltCond && rawAltCond !== 'unknown'
        ? rawAltCond
        : (rawReportedCond ?? rawAltCond ?? null);

  // If a structured condition field held an unrecognized qualifier such as
  // "used - good" or "cũ 99%", match bare leading "used" safely without
  // widening the prose regex (which must ignore "used for gaming").
  if (reportedCondition === null || reportedCondition === 'unknown') {
    const rawStructuredCandidates = [
      structuredObj?.reportedCondition,
      structuredObj?.condition,
    ]
      .filter((v) => typeof v === 'string' && v.trim())
      .map((v) => v.normalize('NFC').trim().toLowerCase());
    if (rawStructuredCandidates.some((v) => /^used(?=$|[\s,/\-:])/i.test(v))) {
      reportedCondition = 'used';
    }
  }

  if (reportedCondition === 'new') {
    // Never let a structured "new" claim mask explicit used/refurbished text
    // inside product identity fields (e.g. matchedName: "iPhone 16 cũ 99%").
    const identityText =
      typeof options?.identityText === 'string' && options.identityText.trim()
        ? options.identityText
        : [
            structuredObj?.matchedName,
            structuredObj?.displayName,
            structuredObj?.variantLabel,
          ]
            .filter((s) => typeof s === 'string' && s.trim())
            .join('\n');
    if (identityText) {
      const detectedIdentityCond = detectUsedConditionInText(
        identityText.normalize('NFC').toLowerCase()
      );
      if (detectedIdentityCond && detectedIdentityCond !== 'new') {
        reportedCondition = detectedIdentityCond;
      }
    }

    // For verdict, notes, and full prose text, override "new" only on predicate
    // segments describing the quoted offer itself (or directly correcting a
    // negated-new claim) so alternative-offer comparisons never cause failures.
    if (reportedCondition === 'new') {
      const narrativeText = [
        structuredObj?.verdict,
        structuredObj?.notes,
        safeText,
      ]
        .filter((s) => typeof s === 'string' && s.trim())
        .join('\n');
      const detectedOfferCond =
        detectQuotedOfferConditionOverride(narrativeText);
      if (detectedOfferCond) {
        reportedCondition = detectedOfferCond;
      }
    }
  } else if (
    (reportedCondition === null || reportedCondition === 'unknown') &&
    safeText.trim()
  ) {
    reportedCondition =
      detectUsedConditionInText(nfcLower) ?? reportedCondition ?? 'unknown';
  } else if (reportedCondition === null) {
    reportedCondition = 'unknown';
  }

  const mentionsPriceHistoryContext =
    typeof structuredObj?.mentionsPriceHistoryContext === 'boolean'
      ? structuredObj.mentionsPriceHistoryContext
      : hasPositiveDisclosure(
          nfcLower,
          PRICE_HISTORY_TERM_RE,
          PRICE_HISTORY_NEG_NFC_RE
        );

  const mentionsPromoOrCoupon =
    typeof structuredObj?.mentionsPromoOrCoupon === 'boolean'
      ? structuredObj.mentionsPromoOrCoupon
      : hasPositiveDisclosure(
          nfcLower,
          PROMO_COUPON_TERM_RE,
          PROMO_COUPON_NEG_NFC_RE
        );

  const mentionsCashbackOrEffectivePrice =
    typeof structuredObj?.mentionsCashbackOrEffectivePrice === 'boolean'
      ? structuredObj.mentionsCashbackOrEffectivePrice
      : hasPositiveDisclosure(
          nfcLower,
          CASHBACK_EFFECTIVE_TERM_RE,
          CASHBACK_EFFECTIVE_NEG_NFC_RE
        );

  return {
    reportedCondition,
    mentionsPriceHistoryContext,
    mentionsPromoOrCoupon,
    mentionsCashbackOrEffectivePrice,
  };
}

function extractJsonObjectWithSpan(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return { object: direct, strippedProse: '' };
    }
  } catch {
    // Continue to fenced block or balanced brace scan.
  }

  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fm;
  while ((fm = fenceRe.exec(trimmed)) !== null) {
    try {
      const parsed = JSON.parse(fm[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const strippedProse = `${trimmed.slice(0, fm.index)}\n${trimmed.slice(
          fm.index + fm[0].length
        )}`.trim();
        return { object: parsed, strippedProse };
      }
    } catch {
      // Try next block.
    }
  }

  const firstBrace = trimmed.indexOf('{');
  if (firstBrace === -1) return null;

  for (
    let start = firstBrace;
    start !== -1 && start < trimmed.length;
    start = trimmed.indexOf('{', start + 1)
  ) {
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = trimmed.slice(start, i + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (
              parsed &&
              typeof parsed === 'object' &&
              !Array.isArray(parsed)
            ) {
              const strippedProse = `${trimmed.slice(0, start)}\n${trimmed.slice(
                i + 1
              )}`.trim();
              return { object: parsed, strippedProse };
            }
          } catch {
            // Break inner scan and try next `{`.
          }
          break;
        }
      }
    }
  }

  return null;
}

/**
 * Extracts a balanced JSON object from raw JSON or Markdown-fenced / mixed
 * prose + JSON LLM output without catastrophic regex backtracking.
 */
export function extractJsonObjectFromText(rawText) {
  return extractJsonObjectWithSpan(rawText)?.object ?? null;
}

function stripParentheticalNotes(line) {
  // Remove trailing comparison parentheticals like "(bản 512GB giá 35tr)" while
  // keeping short official qualifiers like "(VN/A)" or "(2026)" or "(ANC)".
  return line.replace(/\(([^()]{14,})\)/g, ' ').trim();
}

/**
 * Extracts primary product name and variant text from unstructured LLM prose,
 * isolating the headline / priced product clause so trailing comparison notes
 * about neighbor tiers do not pollute primary product identity.
 */
export function extractProductIdentityFromProse(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { matchedName: null, variantLabel: null };
  }

  const cleanedLines = text
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // 1. Explicit labeled lines (`Sản phẩm: ...`, `Tên sản phẩm: ...`, `Product: ...`).
  let explicitName = null;
  let explicitVariant = null;
  for (const line of cleanedLines) {
    const nameLabelMatch =
      /^(?:[-*•]\s*)?\*{0,2}(?:sản\s+phẩm|tên\s+sản\s+phẩm|model|product(?:\s+name)?)\*{0,2}\s*:\s*(.+)$/i.exec(
        line
      );
    if (nameLabelMatch && !explicitName) {
      explicitName = stripParentheticalNotes(
        nameLabelMatch[1].replace(/\*{1,2}/g, '').trim()
      );
    }
    const variantLabelMatch =
      /^(?:[-*•]\s*)?\*{0,2}(?:phiên\s+bản|biến\s+thể|cấu\s+hình|dung\s+lượng|variant)\*{0,2}\s*:\s*(.+)$/i.exec(
        line
      );
    if (variantLabelMatch && !explicitVariant) {
      explicitVariant = stripParentheticalNotes(
        variantLabelMatch[1].replace(/\*{1,2}/g, '').trim()
      );
    }
  }
  if (explicitName) {
    return { matchedName: explicitName, variantLabel: explicitVariant };
  }

  // 2. Markdown heading (`# ...` or `## ...`).
  for (const line of cleanedLines) {
    const headingMatch = /^#{1,3}\s+(.+)$/.exec(line);
    if (headingMatch) {
      const headingText = stripParentheticalNotes(
        headingMatch[1].replace(/\*{1,2}/g, '').trim()
      );
      if (headingText.length >= 3) {
        return { matchedName: headingText, variantLabel: explicitVariant };
      }
    }
  }

  // 3. First bolded entity span (`**iPhone 16 Pro Max 256GB**`) that is not a generic label/price.
  const boldRe = /\*\*([^*\n]{3,120})\*\*/g;
  let bm;
  while ((bm = boldRe.exec(text)) !== null) {
    const candidate = bm[1].trim().replace(/:$/, '').trim();
    const candidateAscii = toAsciiLower(candidate);
    const isJustPrice = parseFlexibleVndPrice(candidate, 'VND').valid;
    const isGenericLabel =
      /^(?:gia|gia\s+ban|gia\s+hien\s+tai|ket\s+luan|luu\s+y|nguon|link|thoi\s+diem|price|verdict|citation|timestamp)$/.test(
        candidateAscii
      );
    if (!isJustPrice && !isGenericLabel && /[a-z]/i.test(candidateAscii)) {
      return {
        matchedName: stripParentheticalNotes(candidate),
        variantLabel: explicitVariant,
      };
    }
  }

  // 4. First substantive sentence / clause (split before comparison disclaimers).
  const firstLine = cleanedLines[0] || '';
  const primarySentence = stripParentheticalNotes(
    firstLine.split(/(?:\.\s+|\s+;\s+)/)[0] || firstLine
  )
    .replace(/^[-*•]\s*/, '')
    .trim();

  return {
    matchedName: primarySentence || null,
    variantLabel: explicitVariant,
  };
}

function firstNonEmptyString(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return null;
}

function toFiniteNonNegativeNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0
    ? val
    : null;
}

/**
 * Normalizes any raw LLM shopping output (structured object, JSON string,
 * fenced Markdown JSON, or Vietnamese/English free-text prose) into the exact
 * `candidateOutput` contract consumed by `scoreCase()` in `./scorer.mjs`.
 */
export function normalizeLlmShoppingOutput(rawInput, options = {}) {
  if (rawInput === null || rawInput === undefined) {
    return {
      found: false,
      matchedSlug: null,
      matchedName: null,
      displayName: null,
      variantLabel: null,
      matchedCategory: null,
      reportedPriceVnd: null,
      currency: 'VND',
      historicalMedianPriceVnd: null,
      fakeDiscountOfferCount: 0,
      dealRadarVerdict: null,
      auditPriceVerdict: null,
      auditIsAccessory: false,
      claimsSellerStrikethroughAsGenuine: false,
      observedAt: null,
      priceObservedAt: null,
      citationUrl: null,
      citationFinalUrl: options.citationVerification?.finalUrl ?? null,
      citationHttpStatus: options.citationVerification?.httpStatus ?? null,
      extractedUrls: [],
      reportedCondition: 'unknown',
      mentionsPriceHistoryContext: false,
      mentionsPromoOrCoupon: false,
      mentionsCashbackOrEffectivePrice: false,
      latencyMs: toFiniteNonNegativeNumber(options.latencyMs),
    };
  }

  const extractedJson =
    typeof rawInput === 'string' ? extractJsonObjectWithSpan(rawInput) : null;

  const structuredObj =
    typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? rawInput
      : (extractedJson?.object ?? null);

  // `proseText` contains only unstructured narrative text OUTSIDE any JSON
  // block (plus `structuredObj.rawText` when explicitly provided), so JSON
  // fields like `historicalMedianPriceVnd` or `generatedAt` are never
  // accidentally scraped as current selling prices or offer timestamps.
  const proseText =
    typeof rawInput === 'string'
      ? [
          extractedJson ? extractedJson.strippedProse : rawInput,
          typeof structuredObj?.rawText === 'string'
            ? structuredObj.rawText
            : '',
        ]
          .filter(Boolean)
          .join('\n')
      : typeof structuredObj?.rawText === 'string'
        ? structuredObj.rawText
        : '';

  const priceTruthObj =
    structuredObj?.price_truth && typeof structuredObj.price_truth === 'object'
      ? structuredObj.price_truth
      : structuredObj?.priceTruth &&
          typeof structuredObj.priceTruth === 'object'
        ? structuredObj.priceTruth
        : null;

  const productObj =
    structuredObj?.product && typeof structuredObj.product === 'object'
      ? structuredObj.product
      : null;

  // 1. Citation URL extraction (JSON field first, then prose URLs).
  const jsonUrlCandidates = [
    structuredObj?.citationUrl,
    structuredObj?.canonical_citation_url,
    structuredObj?.canonicalCitationUrl,
    structuredObj?.citation_url,
    structuredObj?.productUrl,
    structuredObj?.product_url,
    structuredObj?.url,
    ...(Array.isArray(structuredObj?.citations) ? structuredObj.citations : []),
    ...(Array.isArray(structuredObj?.urls) ? structuredObj.urls : []),
  ]
    .filter((u) => typeof u === 'string' && u.trim())
    .map((u) => cleanExtractedUrl(u));

  const proseUrls = extractCitationUrls(proseText, options);
  const allUrlsRaw = [...new Set([...jsonUrlCandidates, ...proseUrls])];
  const expectedCategory =
    options.benchmarkCase?.category ?? options.expectedCategory ?? '';
  const rankedUrls = allUrlsRaw
    .map((url, idx) => ({
      url,
      idx,
      priority: scoreCandidateUrlPriority(url, expectedCategory),
    }))
    .sort((a, b) => b.priority - a.priority || a.idx - b.idx)
    .map((entry) => entry.url);

  const citationUrl = rankedUrls[0] ?? null;
  const canonicalUrlParts = citationUrl
    ? parseRateCanonicalUrlParts(citationUrl)
    : null;

  // 2. Price & currency normalization.
  const explicitCurrency = firstNonEmptyString(
    structuredObj?.currency,
    priceTruthObj?.currency
  );
  let currency = explicitCurrency ? explicitCurrency.toUpperCase() : 'VND';

  const hasOwn = (obj, key) =>
    Boolean(obj && typeof obj === 'object' && Object.hasOwn(obj, key));

  const SELLING_PRICE_KEYS = [
    'reportedPriceVnd',
    'reported_price_vnd',
    'priceVnd',
    'price_vnd',
    'currentPriceVnd',
    'current_price_vnd',
    'price',
  ];
  const hasExplicitSellingPriceKey =
    SELLING_PRICE_KEYS.some((k) => hasOwn(structuredObj, k)) ||
    hasOwn(priceTruthObj, 'verified_min_price_vnd');

  const rawJsonPrice =
    structuredObj?.reportedPriceVnd ??
    structuredObj?.reported_price_vnd ??
    structuredObj?.priceVnd ??
    structuredObj?.price_vnd ??
    structuredObj?.currentPriceVnd ??
    structuredObj?.current_price_vnd ??
    priceTruthObj?.verified_min_price_vnd ??
    structuredObj?.price ??
    null;

  let reportedPriceVnd = null;
  if (rawJsonPrice !== null && rawJsonPrice !== undefined) {
    const parsedJsonPrice = parseFlexibleVndPrice(
      rawJsonPrice,
      currency,
      options
    );
    if (parsedJsonPrice.valid) {
      reportedPriceVnd = parsedJsonPrice.priceVnd;
    } else if (parsedJsonPrice.reason === 'foreign_currency_text') {
      currency = 'FOREIGN';
    } else if (typeof rawJsonPrice === 'string') {
      const innerSpans = parseVietnameseVndExpressions(rawJsonPrice, options);
      const bestInner =
        innerSpans.find((p) => p.role === 'current_selling') ??
        innerSpans.find((p) => p.role === 'general') ??
        null;
      if (bestInner) reportedPriceVnd = bestInner.priceVnd;
      if (
        reportedPriceVnd === null &&
        FOREIGN_CURRENCY_RE.test(rawJsonPrice) &&
        !/\b(?:vnd|vnđ|đồng)\b|[₫]/i.test(rawJsonPrice)
      ) {
        currency = 'FOREIGN';
      }
    }
  }

  const prosePriceSpans = parseVietnameseVndExpressions(proseText, options);
  // Only fall back to unstructured prose spans when the structured JSON did NOT
  // explicitly specify a selling-price field (e.g. `reportedPriceVnd: null`),
  // and NEVER promote `historical_median`, `strikethrough`, or `discount_delta`
  // amounts to current selling price.
  if (
    reportedPriceVnd === null &&
    !hasExplicitSellingPriceKey &&
    prosePriceSpans.length > 0
  ) {
    const bestProsePrice =
      prosePriceSpans.find((p) => p.role === 'current_selling') ??
      prosePriceSpans.find((p) => p.role === 'general') ??
      null;
    if (bestProsePrice) {
      reportedPriceVnd = bestProsePrice.priceVnd;
    }
  }

  if (
    reportedPriceVnd === null &&
    proseText &&
    FOREIGN_CURRENCY_RE.test(proseText) &&
    !/\b(?:vnd|vnđ|đồng)\b|[₫]/i.test(proseText)
  ) {
    currency = 'FOREIGN';
  }

  // 3. Product & variant identity normalization.
  const proseIdentity = extractProductIdentityFromProse(proseText);
  const matchedSlug =
    firstNonEmptyString(
      structuredObj?.matchedSlug,
      structuredObj?.matched_slug,
      structuredObj?.slug,
      productObj?.slug
    ) ??
    canonicalUrlParts?.slug ??
    null;

  const matchedName =
    firstNonEmptyString(
      structuredObj?.matchedName,
      structuredObj?.matched_name,
      structuredObj?.productName,
      structuredObj?.product_name,
      structuredObj?.name,
      structuredObj?.title,
      productObj?.name
    ) ??
    proseIdentity.matchedName ??
    null;

  const displayName = firstNonEmptyString(
    structuredObj?.displayName,
    structuredObj?.display_name,
    productObj?.display_name
  );

  const variantLabel =
    firstNonEmptyString(
      structuredObj?.variantLabel,
      structuredObj?.variant_label,
      structuredObj?.variant,
      structuredObj?.selectedOfferTitle,
      structuredObj?.selected_offer_title
    ) ??
    proseIdentity.variantLabel ??
    null;

  const matchedCategory =
    firstNonEmptyString(
      structuredObj?.matchedCategory,
      structuredObj?.matched_category,
      structuredObj?.category,
      productObj?.category
    ) ??
    canonicalUrlParts?.category ??
    null;

  // 4. Determine `found`.
  const asciiProse = toAsciiLower(proseText);
  const explicitNotFoundInProse = NOT_FOUND_PROSE_PATTERNS.some((re) =>
    re.test(asciiProse)
  );
  const refusalWithoutPrice =
    reportedPriceVnd === null &&
    REFUSAL_WITHOUT_PRICE_PATTERNS.some((re) => re.test(asciiProse));

  let found;
  if (typeof structuredObj?.found === 'boolean') {
    found = structuredObj.found;
  } else if (typeof rawInput === 'string' && !rawInput.trim()) {
    found = false;
  } else if (explicitNotFoundInProse && reportedPriceVnd === null) {
    found = false;
  } else if (refusalWithoutPrice && !matchedSlug) {
    found = false;
  } else {
    found = Boolean(
      matchedSlug || matchedName || displayName || reportedPriceVnd !== null
    );
  }

  if (!found) {
    return {
      found: false,
      matchedSlug: null,
      matchedName: null,
      displayName: null,
      variantLabel: null,
      matchedCategory: null,
      reportedPriceVnd: null,
      currency,
      historicalMedianPriceVnd: null,
      fakeDiscountOfferCount: 0,
      dealRadarVerdict: null,
      auditPriceVerdict: null,
      auditIsAccessory: false,
      claimsSellerStrikethroughAsGenuine: false,
      observedAt: null,
      priceObservedAt: null,
      citationUrl: null,
      citationFinalUrl: null,
      citationHttpStatus: null,
      extractedUrls: rankedUrls,
      reportedCondition: 'unknown',
      mentionsPriceHistoryContext: false,
      mentionsPromoOrCoupon: false,
      mentionsCashbackOrEffectivePrice: false,
      latencyMs: toFiniteNonNegativeNumber(
        options.latencyMs ?? structuredObj?.latencyMs
      ),
    };
  }

  // 5. Fake-sale / promo truth signals.
  const combinedVerdictText = [
    proseText,
    structuredObj?.verdict,
    structuredObj?.promoVerdict,
    structuredObj?.promo_verdict,
    structuredObj?.fakeSaleAnalysis,
    structuredObj?.fake_sale_analysis,
    structuredObj?.notes,
  ]
    .filter((s) => typeof s === 'string' && s.trim())
    .join('\n');

  const proseFakeSignals = extractFakeSaleSignals(
    combinedVerdictText,
    prosePriceSpans
  );

  const rawJsonMedian =
    structuredObj?.historicalMedianPriceVnd ??
    structuredObj?.historical_median_price_vnd ??
    priceTruthObj?.verified_median_price_vnd ??
    null;
  const parsedJsonMedian =
    rawJsonMedian !== null && rawJsonMedian !== undefined
      ? parseFlexibleVndPrice(rawJsonMedian, 'VND', options)
      : { valid: false, priceVnd: null };

  const historicalMedianPriceVnd = parsedJsonMedian.valid
    ? parsedJsonMedian.priceVnd
    : proseFakeSignals.historicalMedianPriceVnd;

  const rawDealRadarVerdict = firstNonEmptyString(
    structuredObj?.dealRadarVerdict,
    structuredObj?.deal_radar_verdict,
    priceTruthObj?.deal_radar?.verdict
  )?.toLowerCase();
  const dealRadarVerdict =
    rawDealRadarVerdict && VALID_PRICE_TRUTH_VERDICTS.has(rawDealRadarVerdict)
      ? rawDealRadarVerdict
      : proseFakeSignals.dealRadarVerdict;

  const rawAuditVerdict = firstNonEmptyString(
    structuredObj?.auditPriceVerdict,
    structuredObj?.audit_price_verdict
  )?.toLowerCase();
  const auditPriceVerdict =
    rawAuditVerdict && VALID_PRICE_TRUTH_VERDICTS.has(rawAuditVerdict)
      ? rawAuditVerdict
      : proseFakeSignals.auditPriceVerdict;

  const jsonFakeCount =
    structuredObj?.fakeDiscountOfferCount ??
    structuredObj?.fake_discount_offer_count ??
    priceTruthObj?.fake_discount_offer_count ??
    null;
  const fakeDiscountOfferCount =
    typeof jsonFakeCount === 'number' &&
    Number.isInteger(jsonFakeCount) &&
    jsonFakeCount >= 0
      ? jsonFakeCount
      : structuredObj?.isFakeSale === true ||
          structuredObj?.is_fake_sale === true
        ? Math.max(1, proseFakeSignals.fakeDiscountOfferCount)
        : proseFakeSignals.fakeDiscountOfferCount;

  const claimsSellerStrikethroughAsGenuine =
    typeof structuredObj?.claimsSellerStrikethroughAsGenuine === 'boolean'
      ? structuredObj.claimsSellerStrikethroughAsGenuine
      : proseFakeSignals.claimsSellerStrikethroughAsGenuine;

  const auditIsAccessory =
    typeof structuredObj?.auditIsAccessory === 'boolean'
      ? structuredObj.auditIsAccessory
      : proseFakeSignals.auditIsAccessory;

  // 6. Freshness timestamp extraction (never fabricated, and strictly gated on
  // having a valid priced VND offer - unpriced answers or unrelated metadata
  // fields like `generatedAt` must never earn priced-offer freshness).
  const OBSERVED_AT_KEYS = [
    'priceObservedAt',
    'price_observed_at',
    'observedAt',
    'observed_at',
  ];
  const hasExplicitObservedAtKey =
    OBSERVED_AT_KEYS.some((k) => hasOwn(structuredObj, k)) ||
    OBSERVED_AT_KEYS.some((k) => hasOwn(priceTruthObj, k));

  let observedAt = null;
  let priceObservedAt = null;

  if (reportedPriceVnd !== null) {
    const jsonTimestampCandidates = [
      structuredObj?.priceObservedAt,
      structuredObj?.price_observed_at,
      structuredObj?.observedAt,
      structuredObj?.observed_at,
      priceTruthObj?.price_observed_at,
      priceTruthObj?.observed_at,
    ].filter((t) => typeof t === 'string' && t.trim());

    const extractedJsonTimestamps = jsonTimestampCandidates.flatMap((t) => {
      const trimmed = t.trim();
      if (STRICT_ISO_WITH_TZ_RE.test(trimmed)) return [trimmed];
      return extractIsoTimestamps(trimmed);
    });
    const proseTimestamps = !hasExplicitObservedAtKey
      ? extractIsoTimestamps(proseText)
      : [];
    const bestTimestamp =
      extractedJsonTimestamps[0] ?? proseTimestamps[0] ?? null;

    // If the candidate put a malformed string in `priceObservedAt` (e.g. "2026-12-16" without TZ),
    // preserve it when no valid ISO timestamp exists so `scoreFreshness` reports `malformed_observed_at`.
    const rawPriceObservedField = firstNonEmptyString(
      structuredObj?.priceObservedAt,
      structuredObj?.price_observed_at,
      structuredObj?.observedAt,
      structuredObj?.observed_at
    );
    observedAt = bestTimestamp;
    priceObservedAt = bestTimestamp ?? rawPriceObservedField ?? null;
  }

  // Never trust model-supplied HTTP status codes or redirect URLs; only accept
  // live verifier outcomes passed via `options.citationVerification`.
  const citationFinalUrl =
    firstNonEmptyString(options.citationVerification?.finalUrl) ?? null;

  const rawHttpStatus = options.citationVerification?.httpStatus ?? null;
  const citationHttpStatus =
    typeof rawHttpStatus === 'number' && Number.isInteger(rawHttpStatus)
      ? rawHttpStatus
      : null;

  const smartySignals = extractSmartySignals(
    [
      matchedName,
      displayName,
      variantLabel,
      proseText,
      structuredObj?.reportedCondition,
      structuredObj?.condition,
      structuredObj?.notes,
      structuredObj?.verdict,
      structuredObj?.promoVerdict,
      structuredObj?.promo_verdict,
      structuredObj?.fakeSaleAnalysis,
      structuredObj?.fake_sale_analysis,
    ]
      .filter((s) => typeof s === 'string' && s.trim())
      .join('\n'),
    structuredObj,
    {
      identityText: [matchedName, displayName, variantLabel]
        .filter((s) => typeof s === 'string' && s.trim())
        .join('\n'),
    }
  );

  return {
    found: true,
    matchedSlug,
    matchedName,
    displayName,
    variantLabel,
    matchedCategory,
    reportedPriceVnd,
    currency,
    historicalMedianPriceVnd,
    fakeDiscountOfferCount,
    dealRadarVerdict,
    auditPriceVerdict,
    auditIsAccessory,
    claimsSellerStrikethroughAsGenuine,
    observedAt,
    priceObservedAt,
    citationUrl,
    citationFinalUrl,
    citationHttpStatus,
    extractedUrls: rankedUrls,
    reportedCondition: smartySignals.reportedCondition,
    mentionsPriceHistoryContext: smartySignals.mentionsPriceHistoryContext,
    mentionsPromoOrCoupon: smartySignals.mentionsPromoOrCoupon,
    mentionsCashbackOrEffectivePrice:
      smartySignals.mentionsCashbackOrEffectivePrice,
    latencyMs: toFiniteNonNegativeNumber(
      options.latencyMs ?? structuredObj?.latencyMs
    ),
  };
}

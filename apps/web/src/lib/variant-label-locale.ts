import { localizeBankTenorLabel } from './bank-savings-locale';
import { toFormatLocale } from './locale-format';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const WHITESPACE_RUN_RE = /\s+/g;

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

// The variant chips of a real-estate project carry the unit type the data
// stores in Vietnamese (`Căn hộ 2 phòng ngủ`). On en pages the known
// unit types show in English; any other label stays as stored
// (DOS/Rate#2343). A bank-savings tenor (`12 tháng`, `Không kỳ hạn`) reads in
// English too (DOS/Rate#2635).
const FIXED: ReadonlyMap<string, string> = new Map([
  ['căn hộ studio', 'Studio apartment'],
  ['shophouse thương mại', 'Commercial shophouse'],
  ['biệt thự & nhà phố', 'Villas & townhouses'],
]);

const BEDROOMS_RE = /^căn hộ (\d{1,2}) phòng ngủ$/i;

const MAX_LOCALE_INPUT_LEN = 128;

export function localizeVariantLabel(
  label: string,
  locale?: string | null
): string {
  if (typeof label !== 'string') return '';
  const cleanLabel = sanitizeLoneSurrogates(label);
  const safeLocale =
    typeof locale === 'string'
      ? sanitizeLoneSurrogates(
          locale.length > MAX_LOCALE_INPUT_LEN
            ? locale.slice(0, MAX_LOCALE_INPUT_LEN)
            : locale
        )
      : undefined;
  const loc = toFormatLocale(safeLocale);
  if (loc === 'vi') return cleanLabel;
  const text = cleanLabel
    .normalize('NFC')
    .trim()
    .replace(WHITESPACE_RUN_RE, ' ');
  const tenor = localizeBankTenorLabel(text, loc);
  if (tenor) return tenor;
  const fixed = FIXED.get(text.toLowerCase());
  if (fixed) return fixed;
  const beds = BEDROOMS_RE.exec(text);
  if (beds) {
    const raw = Number(beds[1]);
    if (Number.isFinite(raw)) {
      const n = raw === 0 ? 0 : Math.trunc(raw);
      return `${n}-bedroom apartment`;
    }
  }
  return cleanLabel;
}

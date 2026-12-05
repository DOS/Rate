import { localizeBankTenorLabel } from './bank-savings-locale';
import { localizeMeasuredDecimals, toFormatLocale } from './locale-format';

// The variant chips of a real-estate project carry the unit type the data
// stores in Vietnamese (`Căn hộ 2 phòng ngủ`). On en and cs pages the known
// unit types show in the page language; any other label stays as stored
// (DOS/Rate#2343). A bank-savings tenor (`12 tháng`, `Không kỳ hạn`) reads in
// the page language too (DOS/Rate#2635).
const FIXED: Readonly<Record<string, { en: string; cs: string }>> = {
  'căn hộ studio': { en: 'Studio apartment', cs: 'Garsoniéra' },
  'shophouse thương mại': {
    en: 'Commercial shophouse',
    cs: 'Komerční shophouse',
  },
  'biệt thự & nhà phố': {
    en: 'Villas & townhouses',
    cs: 'Vily a řadové domy',
  },
};

const BEDROOMS_RE = /^căn hộ (\d{1,2}) phòng ngủ$/i;

export function localizeVariantLabel(
  label: string,
  locale?: string | null
): string {
  const loc = toFormatLocale(locale);
  if (loc === 'vi') return label;
  const text = label.trim().replace(/\s+/g, ' ');
  const tenor = localizeBankTenorLabel(text, loc);
  if (tenor) return tenor;
  const fixed = FIXED[text.toLowerCase()];
  if (fixed) return fixed[loc];
  const beds = BEDROOMS_RE.exec(text);
  if (beds) {
    const n = Number(beds[1]);
    return loc === 'en'
      ? `${n}-bedroom apartment`
      : `Byt s ${n} ${n === 1 ? 'ložnicí' : 'ložnicemi'}`;
  }
  // A size or plan the data stores with a dot (`VPS B (1.5GB)`) reads with
  // the Czech decimal comma (DOS/Rate#2800).
  return localizeMeasuredDecimals(label, loc);
}

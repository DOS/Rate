/**
 * Letters that only Vietnamese uses among the site's languages. Acute vowels
 * (á, é, í, ó, ú, ý) are left out because Czech uses them too.
 */
const VIETNAMESE_RE =
  /[àãèìĩòõùũăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/iu;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_CONTENT_LANG_LEN = 4_000;
const MAX_LOCALE_INPUT_LEN = 128;

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

export function isVietnamese(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const bounded =
    text.length > MAX_CONTENT_LANG_LEN
      ? text.slice(0, MAX_CONTENT_LANG_LEN)
      : text;
  const safe = sanitizeLoneSurrogates(bounded);
  if (safe.length === 0) return false;
  return VIETNAMESE_RE.test(safe.normalize('NFC'));
}

/**
 * `lang` for marketplace or crawler text shown as is: "vi" when it is
 * Vietnamese and the page is in another locale, so screen readers switch
 * voice (WCAG 3.1.2, DOS/Rate#699). The vi locale needs no override.
 */
export function contentLang(
  text: string | number | boolean | null | undefined,
  locale: string
): 'vi' | undefined {
  const cleanLocale =
    typeof locale === 'string'
      ? sanitizeLoneSurrogates(
          locale.length > MAX_LOCALE_INPUT_LEN
            ? locale.slice(0, MAX_LOCALE_INPUT_LEN)
            : locale
        )
          .replace(CONTROL_CHARS_GLOBAL_RE, '')
          .trim()
          .toLowerCase()
      : '';
  const isViLocale =
    cleanLocale === 'vi' ||
    cleanLocale.startsWith('vi-') ||
    cleanLocale.startsWith('vi_');
  return !isViLocale && typeof text === 'string' && isVietnamese(text)
    ? 'vi'
    : undefined;
}

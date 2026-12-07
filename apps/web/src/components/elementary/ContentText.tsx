import { contentLang } from '@/lib/content-lang';

const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cs}]+/gu;

export function sanitizeContentText(
  text: string | number | null | undefined
): string | number | null | undefined {
  if (typeof text === 'string') return text.replace(UNSAFE_TEXT_RE, '');
  if (typeof text === 'number') return Number.isFinite(text) ? text : '';
  return text;
}

/**
 * Marketplace or crawler text, marked `lang="vi"` when it is Vietnamese on a
 * page in another locale (DOS/Rate#699). Renders the bare text otherwise.
 */
export default function ContentText({
  text,
  locale,
  lang: knownLang,
}: {
  text: string | number | null | undefined;
  locale: string;
  /** A language the caller already knows, such as an English spec value. */
  lang?: 'en' | 'vi';
}) {
  const safeText = sanitizeContentText(text);
  const safeKnownLang =
    knownLang === 'en' || knownLang === 'vi' ? knownLang : undefined;
  const lang = safeKnownLang ?? contentLang(safeText, locale);
  return lang ? <span lang={lang}>{safeText}</span> : <>{safeText}</>;
}

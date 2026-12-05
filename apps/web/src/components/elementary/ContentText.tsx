import { contentLang } from '@/lib/content-lang';
import { localizeKeySpecText } from '@/lib/key-spec-text';

/**
 * Marketplace or crawler text, marked `lang="vi"` when it is Vietnamese on a
 * page in another locale (DOS/Rate#699). Renders the bare text otherwise.
 *
 * With `spec`, the text is a specification value and is first put in the
 * page's language by the small key-spec localizer (DOS/Rate#2633); the stored value is
 * unchanged and an unknown phrase keeps its original text.
 */
export default function ContentText({
  text,
  locale,
  lang: knownLang,
  spec,
}: {
  text: string | number | null | undefined;
  locale: string;
  /** A language the caller already knows, such as an English spec value. */
  lang?: 'en' | 'vi';
  /** The text is a spec value: localize it for `locale`. */
  spec?: boolean;
}) {
  if (spec && typeof text === 'string') {
    const shown = localizeKeySpecText(text, locale);
    const specLang = knownLang ?? shown.lang;
    return specLang ? (
      <span lang={specLang}>{shown.text}</span>
    ) : (
      <>{shown.text}</>
    );
  }
  const lang = knownLang ?? contentLang(text, locale);
  return lang ? <span lang={lang}>{text}</span> : <>{text}</>;
}

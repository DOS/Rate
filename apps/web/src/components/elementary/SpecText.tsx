import { localizeKeySpecText } from '@/lib/key-spec-text';

const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cs}]+/gu;

export const sanitizeSpecText = (value: string): string =>
  value.replace(UNSAFE_TEXT_RE, '');

/**
 * A key-spec value (chip, battery) put in the page's language, marked
 * `lang="vi"` when Vietnamese is left (DOS/Rate#2633). The stored value is
 * unchanged and an unknown phrase keeps its original text.
 *
 * Kept apart from `ContentText` on purpose: many client components import
 * `ContentText`, and the phrase table must stay out of the product page's JS
 * (phone budget, e2e/perf-budget.spec.ts). Only the leaderboard, hero and
 * inspect components import this.
 */
export default function SpecText({
  text,
  locale,
}: {
  text: string | number | null | undefined;
  locale: string;
}) {
  if (typeof text !== 'string') {
    return typeof text === 'number' && !Number.isFinite(text) ? null : (
      <>{text}</>
    );
  }
  const cleanText = sanitizeSpecText(text);
  const cleanLocale =
    typeof locale === 'string' ? sanitizeSpecText(locale) : '';
  const shown = localizeKeySpecText(cleanText, cleanLocale);
  const safeText = sanitizeSpecText(shown.text);
  return shown.lang ? (
    <span lang={shown.lang}>{safeText}</span>
  ) : (
    <>{safeText}</>
  );
}

'use client';

import { useLocale, useTranslations } from 'next-intl';
import { analyzerCopy } from '@/lib/analyzer-copy';

type AnalyzerTranslator = ReturnType<typeof useTranslations<'analyzerCopy'>>;

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CONTROL_CHAR_RE = /\p{Cc}/gu;

/** Strips lone UTF-16 surrogates and control chars from analyzer display text. */
export function sanitizeAnalyzerText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(LONE_SURROGATE_RE, '').replace(CONTROL_CHAR_RE, '');
}

/** Plain-text form of {@link AnalyzerText}, e.g. for search (DOS/Rate#647). */
export function analyzerText(text: string, t: AnalyzerTranslator): string {
  const copy = analyzerCopy(typeof text === 'string' ? text : '');
  if ('key' in copy) {
    try {
      return sanitizeAnalyzerText(t(copy.key, copy.values));
    } catch {
      return '';
    }
  }
  return sanitizeAnalyzerText(copy.text);
}

/**
 * Renders a string written by the review analyzer in the active locale when
 * it is one of the analyzer's templates; otherwise the original Vietnamese,
 * marked as such outside the vi locale (DOS/Rate#647).
 */
export default function AnalyzerText({ text }: { text: string }) {
  const t = useTranslations('analyzerCopy');
  const locale = useLocale();
  const copy = analyzerCopy(typeof text === 'string' ? text : '');
  if ('key' in copy)
    return <>{sanitizeAnalyzerText(t(copy.key, copy.values))}</>;
  const clean = sanitizeAnalyzerText(copy.text);
  if (locale === 'vi' || !copy.lang) return <>{clean}</>;
  return (
    <>
      <span lang="vi">{clean}</span>{' '}
      <span className="text-fg-secondary text-[13px]">
        ({t('originalVietnamese')})
      </span>
    </>
  );
}

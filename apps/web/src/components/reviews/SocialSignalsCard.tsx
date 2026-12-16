import { getLocale, getTranslations } from 'next-intl/server';
import ContentText from '@/components/elementary/ContentText';
import StarRating from '@/components/elementary/StarRating';
import { formatNumber } from '@/lib/locale-format';
import { pointCriterionMessageKey } from '@/lib/product-points-display';
import { safeExternalHttpUrl } from '@/lib/seo';
import type { ProductSocialSummary } from '@/lib/social-signals';
import SocialLinkSubmitForm from './SocialLinkSubmitForm';

const DEFAULT_PLATFORM_LABEL = 'Web';

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  youtube: 'YouTube',
  tinhte: 'Tinh Tế',
  voz: 'Voz',
  reddit: 'Reddit',
  otofun: 'Otofun',
  facebook: 'Facebook',
  tiktok: 'TikTok',
  threads: 'Threads',
  other: DEFAULT_PLATFORM_LABEL,
};

const WARNING_TAG_MESSAGE_KEYS = {
  overheating: 'warning_overheating',
  battery_drain: 'warning_battery_drain',
  green_line: 'warning_green_line',
  screen_burn: 'warning_screen_burn',
  hinge_issue: 'warning_hinge_issue',
  charging_issue: 'warning_charging_issue',
  connectivity_issue: 'warning_connectivity_issue',
  warranty_issue: 'warning_warranty_issue',
  build_defect: 'warning_build_defect',
  software_bug: 'warning_software_bug',
} as const;

type WarningTagKey = keyof typeof WARNING_TAG_MESSAGE_KEYS;

const LEGACY_CRITERION_ALIASES: Readonly<Record<string, string>> = {
  screen: 'display',
};

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const WHITESPACE_CONTROL_RE = /[\r\n\t]+/g;
const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function sanitizeSocialText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(WHITESPACE_CONTROL_RE, ' ')
    .replace(CONTROL_CHAR_GLOBAL_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function trimEdgeChar(value: string, ch: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === ch) start += 1;
  while (end > start && value[end - 1] === ch) end -= 1;
  return value.slice(start, end);
}

export function normalizeSocialKey(raw: unknown): string {
  const lowered = sanitizeSocialText(raw)
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (!lowered || UNSAFE_OBJECT_KEYS.has(lowered)) return '';
  const cleaned = trimEdgeChar(lowered, '_');
  if (!cleaned || UNSAFE_OBJECT_KEYS.has(cleaned)) return '';
  return cleaned;
}

function toSafeTestIdPart(raw: string): string {
  const replaced = raw.replace(/[^a-z0-9_-]+/g, '-');
  return trimEdgeChar(replaced, '-') || 'item';
}

function formatFallbackTokenLabel(raw: unknown): string {
  return sanitizeSocialText(raw)
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolvePlatformLabel(rawPlatform: unknown): string {
  const clean = sanitizeSocialText(rawPlatform);
  if (!clean) return DEFAULT_PLATFORM_LABEL;
  const lower = clean.toLowerCase();
  if (Object.hasOwn(PLATFORM_LABELS, lower)) {
    return PLATFORM_LABELS[lower] ?? DEFAULT_PLATFORM_LABEL;
  }
  return clean;
}

function isKnownWarningTag(key: string): key is WarningTagKey {
  return Object.hasOwn(WARNING_TAG_MESSAGE_KEYS, key);
}

function resolveWarningLabel(
  rawTag: unknown,
  translate: (key: (typeof WARNING_TAG_MESSAGE_KEYS)[WarningTagKey]) => string
): { key: string; label: string } | null {
  const normalized = normalizeSocialKey(rawTag);
  if (!normalized) return null;
  if (isKnownWarningTag(normalized)) {
    try {
      const translated = sanitizeSocialText(
        translate(WARNING_TAG_MESSAGE_KEYS[normalized])
      );
      if (translated) {
        return { key: normalized, label: translated };
      }
    } catch {
      // Fall through to sanitized fallback token.
    }
  }
  const fallback = formatFallbackTokenLabel(rawTag);
  if (!fallback) return null;
  return { key: normalized, label: fallback };
}

function resolveCriterionLabel(
  rawKey: unknown,
  translateReviews: (
    key: NonNullable<ReturnType<typeof pointCriterionMessageKey>>
  ) => string
): { key: string; label: string; isLegacyAlias: boolean } | null {
  const normalized = normalizeSocialKey(rawKey);
  if (!normalized) return null;
  const isLegacyAlias = Object.hasOwn(LEGACY_CRITERION_ALIASES, normalized);
  const canonicalKey = isLegacyAlias
    ? (LEGACY_CRITERION_ALIASES[normalized] ?? normalized)
    : normalized;
  const msgKey = pointCriterionMessageKey(canonicalKey);
  if (msgKey) {
    try {
      const translated = sanitizeSocialText(translateReviews(msgKey));
      if (translated) {
        return { key: canonicalKey, label: translated, isLegacyAlias };
      }
    } catch {
      // Fall through to sanitized fallback token.
    }
  }
  const fallback = formatFallbackTokenLabel(canonicalKey);
  if (!fallback) return null;
  return { key: canonicalKey, label: fallback, isLegacyAlias };
}

function normalizePositiveCount(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const floored = Math.floor(raw);
  return floored > 0 ? floored : null;
}

function normalizeNonNegativeCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return 0;
  return Math.floor(raw);
}

function isValidStarScore(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= 5;
}

export default async function SocialSignalsCard({
  masterProductId,
  summary,
}: {
  masterProductId: string;
  summary: ProductSocialSummary | null;
}) {
  const [locale, t, tReviews] = await Promise.all([
    getLocale(),
    getTranslations('socialSignals'),
    getTranslations('reviews'),
  ]);

  const safeWarnings =
    summary && Array.isArray(summary.recurring_warnings)
      ? summary.recurring_warnings.flatMap((w) => {
          const resolved = resolveWarningLabel(w?.tag, (key) => t(key));
          const count = normalizePositiveCount(w?.count);
          if (!resolved || count === null) return [];
          return [
            {
              key: resolved.key,
              label: resolved.label,
              countText: formatNumber(count, locale),
            },
          ];
        })
      : [];

  const safeCriteriaByKey = new Map<
    string,
    { key: string; label: string; score: number; isLegacyAlias: boolean }
  >();
  if (
    summary &&
    summary.criteria_averages &&
    typeof summary.criteria_averages === 'object' &&
    !Array.isArray(summary.criteria_averages)
  ) {
    for (const [rawKey, rawScore] of Object.entries(
      summary.criteria_averages
    )) {
      if (!isValidStarScore(rawScore)) continue;
      const resolved = resolveCriterionLabel(rawKey, (key) => tReviews(key));
      if (!resolved) continue;
      const existing = safeCriteriaByKey.get(resolved.key);
      if (!existing || (existing.isLegacyAlias && !resolved.isLegacyAlias)) {
        safeCriteriaByKey.set(resolved.key, {
          key: resolved.key,
          label: resolved.label,
          score: rawScore,
          isLegacyAlias: resolved.isLegacyAlias,
        });
      }
    }
  }
  const safeCriteria = [...safeCriteriaByKey.values()];

  const safeHighlights =
    summary && Array.isArray(summary.top_highlights)
      ? summary.top_highlights.flatMap((h, index) => {
          const summaryText = sanitizeSocialText(h?.ai_summary);
          const safeUrl = safeExternalHttpUrl(h?.canonical_url);
          const hasValidRating = isValidStarScore(h?.ai_rating_5);
          if (!summaryText && !hasValidRating) return [];
          return [
            {
              itemKey: `${safeUrl ?? 'highlight'}-${index}`,
              platformLabel: resolvePlatformLabel(h?.source_platform),
              rating: hasValidRating ? h.ai_rating_5 : null,
              safeUrl,
              aiSummary: summaryText,
            },
          ];
        })
      : [];

  const overallRating =
    summary && isValidStarScore(summary.social_rating_weighted)
      ? summary.social_rating_weighted
      : null;

  const sourceCountText = summary
    ? formatNumber(
        normalizeNonNegativeCount(summary.social_review_count),
        locale
      )
    : '';

  return (
    <section
      data-testid="social-signals-card"
      className="rate-cv-auto rate-cv-auto-sm mt-[16px] rounded-[var(--rate-radius-card)] border-[1px] border-solid border-border-subtle bg-surface p-[16px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-[8px]">
        <h3 className="m-0 text-[15px] font-bold text-fg-primary">
          {t('sectionTitle')}
        </h3>
        {summary ? (
          <span
            data-testid="social-signals-summary-badge"
            className="inline-flex flex-wrap items-center gap-[6px] rounded-full border-[1px] border-solid border-status-good-fg/40 bg-status-good-bg px-[10px] py-[3px] text-[12px] font-semibold text-fg-primary"
          >
            <StarRating
              value={overallRating}
              size="sm"
              testId="social-signals-overall-rating"
            />
            <span aria-hidden="true">·</span>
            <span>{t('sourceCount', { count: sourceCountText })}</span>
          </span>
        ) : (
          <span className="text-[12px] text-fg-muted">{t('emptyState')}</span>
        )}
      </div>

      {summary && (
        <>
          <p className="mt-[6px]! mb-[10px]! text-[12px]! text-fg-secondary!">
            {t('weightedDisclaimer')}
          </p>

          {safeWarnings.length > 0 && (
            <div
              data-testid="social-recurring-warnings"
              className="mb-[10px] flex flex-wrap gap-[6px]"
            >
              {safeWarnings.map((w, index) => (
                <span
                  key={`${w.key}-${index}`}
                  data-testid={`social-warning-${toSafeTestIdPart(w.key)}`}
                  className="inline-flex items-center gap-[4px] rounded-full border-[1px] border-solid border-status-warn-fg/40 bg-status-warn-bg px-[9px] py-[3px] text-[11px] font-semibold text-status-warn-fg"
                >
                  {w.label} ({w.countText})
                </span>
              ))}
            </div>
          )}

          {safeCriteria.length > 0 && (
            <div
              data-testid="social-criteria-averages"
              className="mb-[10px] flex flex-wrap gap-[8px]"
            >
              {safeCriteria.map((entry) => (
                <span
                  key={entry.key}
                  data-testid={`social-criterion-${toSafeTestIdPart(entry.key)}`}
                  className="inline-flex items-center gap-[6px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[8px] py-[4px] text-[12px] text-fg-primary"
                >
                  <span>{entry.label}</span>
                  <StarRating value={entry.score} variant="single" size="sm" />
                </span>
              ))}
            </div>
          )}

          {safeHighlights.length > 0 && (
            <ul
              data-testid="social-top-highlights"
              className="m-0 list-none space-y-[8px] p-0"
            >
              {safeHighlights.map((h) => (
                <li
                  key={h.itemKey}
                  className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-canvas p-[10px] text-[13px] text-fg-primary"
                >
                  <div className="flex flex-wrap items-center justify-between gap-[6px] text-[11px] text-fg-muted">
                    <span className="inline-flex items-center gap-[6px]">
                      <span>{h.platformLabel}</span>
                      {h.rating !== null && (
                        <>
                          <span aria-hidden="true">·</span>
                          <StarRating
                            value={h.rating}
                            variant="single"
                            size="sm"
                          />
                        </>
                      )}
                    </span>
                    {h.safeUrl && (
                      <a
                        href={h.safeUrl}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        className="text-brand underline"
                      >
                        {t('viewSource')}
                      </a>
                    )}
                  </div>
                  {h.aiSummary.length > 0 && (
                    <p className="mt-[4px]! mb-0! text-[13px]! leading-[1.45]! text-fg-secondary!">
                      <ContentText text={h.aiSummary} locale={locale} />
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <SocialLinkSubmitForm
        masterProductId={masterProductId}
        triggerLabel={t('submitTrigger')}
      />
    </section>
  );
}

import { getTranslations } from 'next-intl/server';
import type { ProductSocialSummary } from '@/lib/social-signals';
import SocialLinkSubmitForm from './SocialLinkSubmitForm';

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  youtube: 'YouTube',
  tinhte: 'Tinh Tế',
  voz: 'Voz',
  reddit: 'Reddit',
  otofun: 'Otofun',
  facebook: 'Facebook',
  tiktok: 'TikTok',
  threads: 'Threads',
  other: 'Web',
};

export default async function SocialSignalsCard({
  masterProductId,
  summary,
}: {
  masterProductId: string;
  summary: ProductSocialSummary | null;
}) {
  const t = await getTranslations('socialSignals');

  return (
    <section
      data-testid="social-signals-card"
      className="mt-[16px] rounded-[var(--rate-radius-card)] border-[1px] border-solid border-border-subtle bg-surface p-[16px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-[8px]">
        <h3 className="m-0 text-[15px] font-bold text-fg-primary">
          {t('sectionTitle')}
        </h3>
        {summary ? (
          <span className="inline-flex items-center gap-[6px] rounded-full border-[1px] border-solid border-status-good-fg/40 bg-status-good-bg px-[10px] py-[3px] text-[12px] font-semibold text-fg-primary">
            ★ {summary.social_rating_weighted.toFixed(1)} / 5.0 ·{' '}
            {t('sourceCount', { count: summary.social_review_count })}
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

          {summary.recurring_warnings.length > 0 && (
            <div
              data-testid="social-recurring-warnings"
              className="mb-[10px] flex flex-wrap gap-[6px]"
            >
              {summary.recurring_warnings.map((w) => (
                <span
                  key={w.tag}
                  className="inline-flex items-center gap-[4px] rounded-full border-[1px] border-solid border-status-warn-fg/40 bg-status-warn-bg px-[9px] py-[3px] text-[11px] font-semibold text-status-warn-fg"
                >
                  {w.tag.replace(/_/g, ' ')} ({w.count})
                </span>
              ))}
            </div>
          )}

          {Object.keys(summary.criteria_averages).length > 0 && (
            <div className="mb-[10px] flex flex-wrap gap-[8px]">
              {Object.entries(summary.criteria_averages).map(([k, v]) => (
                <span
                  key={k}
                  className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[8px] py-[4px] text-[12px] text-fg-primary"
                >
                  {k}:{' '}
                  <strong className="text-fg-primary">{v.toFixed(1)}/5</strong>
                </span>
              ))}
            </div>
          )}

          {summary.top_highlights.length > 0 && (
            <ul className="m-0 list-none space-y-[8px] p-0">
              {summary.top_highlights.map((h) => (
                <li
                  key={h.canonical_url}
                  className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-canvas p-[10px] text-[13px] text-fg-primary"
                >
                  <div className="flex flex-wrap items-center justify-between gap-[6px] text-[11px] text-fg-muted">
                    <span>
                      {PLATFORM_LABELS[h.source_platform] ?? h.source_platform}{' '}
                      · ★ {h.ai_rating_5.toFixed(1)}
                    </span>
                    <a
                      href={h.canonical_url}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="text-brand underline"
                    >
                      {t('viewSource')}
                    </a>
                  </div>
                  <p className="mt-[4px]! mb-0! text-[13px]! leading-[1.45]! text-fg-secondary!">
                    {h.ai_summary}
                  </p>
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

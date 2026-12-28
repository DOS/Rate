'use client';

import React, {
  Component,
  Suspense,
  useCallback,
  useState,
  type ReactNode,
} from 'react';
import type { WatchlistAiAdvisorProps } from './WatchlistAiAdvisor';

const InnerWatchlistAiAdvisor = React.lazy(
  () => import('./WatchlistAiAdvisor')
);

interface AdvisorErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface AdvisorErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps `/watchlist` intact if the deferred `WatchlistAiAdvisor` chunk fails
 * to load (e.g. transient network failure or stale deployment chunk).
 */
class AdvisorErrorBoundary extends Component<
  AdvisorErrorBoundaryProps,
  AdvisorErrorBoundaryState
> {
  state: AdvisorErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): AdvisorErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

function getShellCopy(locale?: string) {
  const isEn =
    typeof locale === 'string' && locale.trim().toLowerCase().startsWith('en');
  return isEn
    ? {
        eyebrow: 'AI TIMING ADVISOR',
        title: 'Buy now or wait for a drop?',
        hint: 'One click checks every watched retail item via EU Omnibus 30-day floors and 90-day cycles. Loads only when you click analyze.',
        cta: (count: number) =>
          count > 0 ? `Analyze with AI (${count})` : 'Open AI Timing Advisor',
        loading: 'Loading AI Timing Advisor...',
        error:
          'Unable to load the AI Timing Advisor right now. Your watchlist remains fully usable.',
      }
    : {
        eyebrow: 'CỐ VẤN THỜI ĐIỂM AI',
        title: 'Nên mua ngay hay chờ giảm thêm?',
        hint: 'Một chạm để quét toàn bộ sản phẩm bán lẻ theo đáy 30 ngày EU Omnibus và chu kỳ 90 ngày. Chỉ tải khi bấm phân tích.',
        cta: (count: number) =>
          count > 0
            ? `Phân tích AI (${count} sản phẩm)`
            : 'Mở cố vấn thời điểm AI',
        loading: 'Đang tải cố vấn thời điểm AI...',
        error:
          'Không thể tải mô-đun cố vấn AI lúc này. Danh sách theo dõi vẫn hoạt động bình thường.',
      };
}

/**
 * Zero-initial-JS wrapper around `WatchlistAiAdvisor`: renders a minimal
 * accessible trigger card until the user clicks Analyze (or SSR/test fixtures
 * are supplied), then lazily loads the advisor chunk and runs immediately.
 */
export default function LazyWatchlistAiAdvisor(props: WatchlistAiAdvisorProps) {
  const hasFixtures =
    (props.initialResults && Object.keys(props.initialResults).length > 0) ||
    (props.initialErrors && Object.keys(props.initialErrors).length > 0) ||
    props.autoStart === true;

  const [mounted, setMounted] = useState<boolean>(hasFixtures);
  const [startOnMount, setStartOnMount] = useState<boolean>(
    props.autoStart === true
  );

  const handleOpen = useCallback(() => {
    setStartOnMount(true);
    setMounted(true);
  }, []);

  const copy = getShellCopy(props.locale);
  const eligibleCount = props.items.filter(
    (entry) => entry.isEligible && entry.currency === 'VND'
  ).length;

  const fallback = (
    <section
      aria-busy="true"
      data-testid="watchlist-ai-advisor-loading"
      className="mb-[24px] w-full max-w-full min-w-0 rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface p-[16px] sm:p-[24px]"
    >
      <div className="text-[13px] font-medium text-fg-secondary">
        {copy.loading}
      </div>
    </section>
  );

  const errorFallback = (
    <section
      role="status"
      data-testid="watchlist-ai-advisor-error"
      className="mb-[24px] w-full max-w-full min-w-0 rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface p-[16px] sm:p-[24px]"
    >
      <div className="text-[13px] text-fg-secondary">{copy.error}</div>
    </section>
  );

  if (!mounted) {
    return (
      <section
        aria-label={copy.eyebrow}
        data-testid="watchlist-ai-advisor-trigger"
        data-lazy-section="watchlist-ai-advisor"
        className="mb-[24px] w-full max-w-full min-w-0 rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface p-[16px] shadow-xs sm:p-[24px]"
      >
        <div className="flex flex-col gap-[12px] sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <span className="rate-eyebrow mb-[6px]">{copy.eyebrow}</span>
            <h2 className="mt-[0px]! mb-[4px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
              {copy.title}
            </h2>
            <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {copy.hint}
            </p>
          </div>
          <button
            type="button"
            onClick={handleOpen}
            disabled={eligibleCount === 0}
            data-testid="ai-advisor-launch-btn"
            className="inline-flex min-h-[44px] w-full shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] bg-brand px-[16px] py-[10px] text-[14px] font-semibold text-brand-fg transition-colors hover:bg-brand-hover hover:text-brand-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none sm:w-auto"
          >
            {copy.cta(eligibleCount)}
          </button>
        </div>
      </section>
    );
  }

  return (
    <AdvisorErrorBoundary fallback={errorFallback}>
      <Suspense fallback={fallback}>
        <InnerWatchlistAiAdvisor {...props} autoStart={startOnMount} />
      </Suspense>
    </AdvisorErrorBoundary>
  );
}

'use client';

import { SpriteIcon } from '@/components/elementary/IconSprite';
import {
  buildAiDealHuntBridgeHref,
  getAiDealHuntCopy,
  isAiDealHuntCategorySupported,
  isAiDealHuntCurrencySupported,
  type AiDealHuntBridgeInput,
} from '@/lib/ai-deal-hunt-bridge';
import { sanitizeInlineText } from '@/lib/client-guards';
import { cn } from '@/lib/utils';

export interface AiDealHuntButtonProps extends AiDealHuntBridgeInput {
  readonly label?: string;
  readonly compact?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

/**
 * 1-click automation action that opens Watchlist with a pre-filled Shopping
 * Intent rule (`/watchlist?intent=...&edited=1&...#shopping-intent`).
 *
 * Uses a plain relative anchor so SSR stays safe even outside
 * NextIntlClientProvider and respects `localePrefix: 'never'`.
 */
export default function AiDealHuntButton({
  query,
  productName,
  compareNames,
  brand,
  categorySlug,
  lowestVerifiedPrice,
  maxPriceVnd,
  currency,
  discountPct,
  trustedMerchantsOnly = true,
  genuineDealsOnly = true,
  locale,
  label,
  compact = false,
  className,
  testId = 'ai-deal-hunt-btn',
}: AiDealHuntButtonProps) {
  if (
    !isAiDealHuntCategorySupported(categorySlug) ||
    !isAiDealHuntCurrencySupported(currency)
  ) {
    return null;
  }

  const copy = getAiDealHuntCopy(locale);
  const href = buildAiDealHuntBridgeHref({
    query,
    productName,
    compareNames,
    brand,
    categorySlug,
    lowestVerifiedPrice,
    maxPriceVnd,
    currency,
    discountPct,
    trustedMerchantsOnly,
    genuineDealsOnly,
    locale,
  });

  const visibleLabel =
    sanitizeInlineText(label, 80, true) ||
    (compact ? copy.buttonShortLabel : copy.buttonLabel);

  const safeProductHint = sanitizeInlineText(
    typeof productName === 'string' && productName.trim()
      ? productName
      : Array.isArray(compareNames) && compareNames.length > 0
        ? compareNames
            .filter((n) => typeof n === 'string' && n.trim())
            .join(', ')
        : '',
    160,
    true
  );

  const ariaLabel = safeProductHint
    ? `${copy.buttonAriaPrefix}: ${safeProductHint}`
    : visibleLabel;

  return (
    <a
      href={href}
      data-testid={sanitizeInlineText(testId, 64, false) || 'ai-deal-hunt-btn'}
      data-slot="ai-deal-hunt-button"
      aria-label={ariaLabel}
      className={cn(
        'inline-flex min-h-[44px] min-w-0 cursor-pointer items-center justify-center gap-[6px] rounded-[var(--rate-radius-btn)] border border-ink-primary/40 bg-brand-bg px-[12px] text-[13px] leading-[1.15] font-semibold text-ink-primary no-underline transition-colors hover:border-ink-primary hover:bg-brand-bg/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none',
        compact ? 'whitespace-nowrap' : 'whitespace-normal text-center',
        className
      )}
    >
      <SpriteIcon
        name="starFill"
        className="shrink-0 text-[14px]"
        aria-hidden="true"
      />
      <span className={compact ? 'truncate' : undefined}>{visibleLabel}</span>
    </a>
  );
}

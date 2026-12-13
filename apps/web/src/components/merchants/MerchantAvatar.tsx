'use client';

import { useEffect, useRef, useState } from 'react';
import { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import { sanitizeInlineText } from '@/lib/client-guards';
import { sanitizeMerchantLogoUrl } from '@/lib/merchant-logo';

export type MerchantAvatarSize = 'sm' | 'md' | 'lg' | 'xl';

export interface MerchantAvatarProps {
  readonly name: string;
  readonly platform: string;
  readonly logoUrl?: string | null;
  readonly size?: MerchantAvatarSize;
  readonly loading?: 'eager' | 'lazy';
  readonly className?: string;
}

const AVATAR_SIZE_TOKENS: Record<
  MerchantAvatarSize,
  { readonly box: string; readonly radius: string }
> = {
  sm: { box: 'h-[20px] w-[20px]', radius: 'rounded-[5px]' },
  md: { box: 'h-[40px] w-[40px]', radius: 'rounded-[10px]' },
  lg: { box: 'h-[56px] w-[56px]', radius: 'rounded-[14px]' },
  xl: { box: 'h-[72px] w-[72px]', radius: 'rounded-[16px]' },
};

interface MerchantLogoAttemptProps {
  readonly safeLogoUrl: string;
  readonly safeAlt: string;
  readonly platform: string;
  readonly size: MerchantAvatarSize;
  readonly loading: 'eager' | 'lazy';
  readonly className: string;
}

function MerchantLogoAttempt({
  safeLogoUrl,
  safeAlt,
  platform,
  size,
  loading,
  className,
}: MerchantLogoAttemptProps) {
  const [failed, setFailed] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth === 0) {
      setFailed(true);
    }
  }, []);

  if (failed) {
    return (
      <StoreLogoIcon platform={platform} size={size} className={className} />
    );
  }

  const tokens = AVATAR_SIZE_TOKENS[size] ?? AVATAR_SIZE_TOKENS.lg;
  const showCornerBadge = size !== 'sm';

  return (
    <span
      data-merchant-avatar="logo"
      className={['relative inline-flex shrink-0', tokens.box, className]
        .filter(Boolean)
        .join(' ')}
    >
      <span
        className={[
          'flex h-full w-full items-center justify-center overflow-hidden border-[1px] border-solid border-border-subtle bg-white',
          tokens.radius,
        ].join(' ')}
      >
        <img
          ref={imgRef}
          src={safeLogoUrl}
          alt={safeAlt}
          loading={loading}
          decoding="async"
          referrerPolicy="no-referrer"
          data-rate-image=""
          onError={() => setFailed(true)}
          className="h-full w-full object-contain p-[2px]"
        />
      </span>
      {showCornerBadge ? (
        <span
          aria-hidden="true"
          data-merchant-avatar-badge=""
          className="pointer-events-none absolute -right-[3px] -bottom-[3px] inline-flex rounded-[5px] bg-surface p-[1px] ring-1 ring-border-subtle"
        >
          <StoreLogoIcon platform={platform} size="2xs" />
        </span>
      ) : null}
    </span>
  );
}

/**
 * Displays a merchant's real logo when a valid HTTPS URL is available, paired
 * with a compact bottom-right marketplace platform badge. Falls back cleanly
 * to `<StoreLogoIcon />` with matching dimensions when absent or on load error.
 */
export default function MerchantAvatar({
  name,
  platform,
  logoUrl,
  size = 'lg',
  loading = 'lazy',
  className = '',
}: MerchantAvatarProps) {
  const safeLogoUrl = sanitizeMerchantLogoUrl(logoUrl);

  if (!safeLogoUrl) {
    return (
      <StoreLogoIcon platform={platform} size={size} className={className} />
    );
  }

  const safeAlt = sanitizeInlineText(name, 160, true);
  return (
    <MerchantLogoAttempt
      key={safeLogoUrl}
      safeLogoUrl={safeLogoUrl}
      safeAlt={safeAlt}
      platform={platform}
      size={size}
      loading={loading}
      className={className}
    />
  );
}

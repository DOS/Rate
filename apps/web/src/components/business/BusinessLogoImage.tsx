'use client';

import { useEffect, useRef, useState } from 'react';
import { sanitizeInlineText } from '@/lib/client-guards';
import { sanitizeMerchantLogoUrl } from '@/lib/merchant-logo';
import { BusinessIcon } from './BusinessIcon';

export type BusinessLogoSize = 'md' | 'lg';

export interface BusinessLogoImageProps {
  readonly name: string;
  readonly logoUrl?: string | null;
  readonly size?: BusinessLogoSize;
  readonly loading?: 'eager' | 'lazy';
  readonly className?: string;
}

const BUSINESS_LOGO_SIZE_TOKENS: Record<
  BusinessLogoSize,
  {
    readonly frame: string;
    readonly fallbackBg: string;
    readonly iconSize: number;
  }
> = {
  md: {
    frame: 'h-11 w-11 rounded-[8px] p-[4px]',
    fallbackBg: 'bg-surface',
    iconSize: 20,
  },
  lg: {
    frame: 'h-16 w-16 rounded-[12px] p-[6px]',
    fallbackBg: 'bg-elevated',
    iconSize: 28,
  },
};

interface BusinessLogoAttemptProps {
  readonly safeLogoUrl: string;
  readonly safeAlt: string;
  readonly size: BusinessLogoSize;
  readonly loading: 'eager' | 'lazy';
  readonly className: string;
}

function BusinessLogoFallback({
  size,
  className,
}: {
  readonly size: BusinessLogoSize;
  readonly className: string;
}) {
  const tokens =
    BUSINESS_LOGO_SIZE_TOKENS[size] ?? BUSINESS_LOGO_SIZE_TOKENS.md;
  return (
    <div
      data-business-logo="fallback"
      className={[
        'flex shrink-0 items-center justify-center overflow-hidden border-[1px] border-solid border-border-subtle',
        tokens.frame,
        tokens.fallbackBg,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <BusinessIcon
        name="building"
        aria-hidden="true"
        size={tokens.iconSize}
        className="text-fg-secondary"
      />
    </div>
  );
}

function BusinessLogoAttempt({
  safeLogoUrl,
  safeAlt,
  size,
  loading,
  className,
}: BusinessLogoAttemptProps) {
  const [failed, setFailed] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth === 0) {
      setFailed(true);
    }
  }, []);

  if (failed) {
    return <BusinessLogoFallback size={size} className={className} />;
  }

  const tokens =
    BUSINESS_LOGO_SIZE_TOKENS[size] ?? BUSINESS_LOGO_SIZE_TOKENS.md;

  return (
    <div
      data-business-logo="image"
      className={[
        'flex shrink-0 items-center justify-center overflow-hidden border-[1px] border-solid border-border-subtle bg-white',
        tokens.frame,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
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
        className="max-h-full max-w-full object-contain"
      />
    </div>
  );
}

/**
 * Resilient verified-business logo tile with strict HTTPS sanitization and
 * automatic `onError` fallback to the `BusinessIcon` building glyph (zero broken-image icon or CLS).
 */
export default function BusinessLogoImage({
  name,
  logoUrl,
  size = 'md',
  loading = 'lazy',
  className = '',
}: BusinessLogoImageProps) {
  const safeLogoUrl = sanitizeMerchantLogoUrl(logoUrl);

  if (!safeLogoUrl) {
    return <BusinessLogoFallback size={size} className={className} />;
  }

  const safeAlt = sanitizeInlineText(name, 160, true);
  return (
    <BusinessLogoAttempt
      key={safeLogoUrl}
      safeLogoUrl={safeLogoUrl}
      safeAlt={safeAlt}
      size={size}
      loading={loading}
      className={className}
    />
  );
}

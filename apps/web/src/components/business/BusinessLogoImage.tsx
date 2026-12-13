'use client';

import { useEffect, useRef, useState } from 'react';
import { BsBuilding } from 'react-icons/bs';
import { sanitizeInlineText } from '@/lib/client-guards';
import { sanitizeMerchantLogoUrl } from '@/lib/merchant-logo';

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

/**
 * Resilient verified-business logo tile with strict HTTPS sanitization and
 * automatic `onError` fallback to `BsBuilding` (zero broken-image icon or CLS).
 */
export default function BusinessLogoImage({
  name,
  logoUrl,
  size = 'md',
  loading = 'lazy',
  className = '',
}: BusinessLogoImageProps) {
  const safeLogoUrl = sanitizeMerchantLogoUrl(logoUrl);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  const showImage = safeLogoUrl !== null && failedUrl !== safeLogoUrl;

  useEffect(() => {
    const el = imgRef.current;
    if (safeLogoUrl && el && el.complete && el.naturalWidth === 0) {
      setFailedUrl(safeLogoUrl);
    }
  }, [safeLogoUrl]);

  const tokens =
    BUSINESS_LOGO_SIZE_TOKENS[size] ?? BUSINESS_LOGO_SIZE_TOKENS.md;
  const safeAlt = sanitizeInlineText(name, 160, true);

  return (
    <div
      data-business-logo={showImage ? 'image' : 'fallback'}
      className={[
        'flex shrink-0 items-center justify-center overflow-hidden border-[1px] border-solid border-border-subtle',
        tokens.frame,
        showImage ? 'bg-white' : tokens.fallbackBg,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {showImage ? (
        <img
          key={safeLogoUrl}
          ref={imgRef}
          src={safeLogoUrl}
          alt={safeAlt}
          loading={loading}
          decoding="async"
          referrerPolicy="no-referrer"
          data-rate-image=""
          onError={() => setFailedUrl(safeLogoUrl)}
          className="max-h-full max-w-full object-contain"
        />
      ) : (
        <BsBuilding
          aria-hidden="true"
          size={tokens.iconSize}
          className="text-fg-secondary"
        />
      )}
    </div>
  );
}

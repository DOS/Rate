import type { NextRequest } from 'next/server';
import {
  formatProductDisplayTitle,
  type FormatProductDisplayTitleOptions,
  type ProductDisplayTitleInput,
} from '@/lib/product-display-title';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';

/**
 * Parses `?locale=` from an API v1 request and normalizes it to a supported
 * Rate locale (`vi`, `en`, or `cs`), defaulting safely to `'vi'`.
 */
export function parseApiDisplayLocale(
  request: Request | NextRequest
): SupportedRateLocale {
  const fromNextUrl =
    'nextUrl' in request
      ? request.nextUrl?.searchParams?.get('locale')
      : undefined;
  if (fromNextUrl !== undefined) {
    return normalizeRateLocale(fromNextUrl);
  }
  if (typeof request.url === 'string' && request.url.length > 0) {
    try {
      return normalizeRateLocale(
        new URL(request.url).searchParams.get('locale')
      );
    } catch {
      return 'vi';
    }
  }
  return 'vi';
}

/**
 * Attaches an additive localized `display_name` property to an API product
 * payload while leaving the raw stored `name` untouched.
 */
export function withApiDisplayName<T extends ProductDisplayTitleInput>(
  product: T,
  locale: SupportedRateLocale,
  options?: FormatProductDisplayTitleOptions
): T & { display_name: string } {
  return {
    ...product,
    display_name: formatProductDisplayTitle(product, locale, options),
  };
}

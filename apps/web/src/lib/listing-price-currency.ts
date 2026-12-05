/**
 * The currency a listing price is quoted in, from its category alone.
 *
 * Kept apart from rate-domain-core (3.7k lines of classification regexes and
 * tables) so a client component that only has a category slug, such as the
 * compare tray on every product page, does not ship all of that code
 * (DOS/Rate#2830).
 */
export function listingCurrencyForCategory(
  categorySlug: string | null | undefined
): 'VND' | 'PCT' {
  return categorySlug === 'bank-savings' ? 'PCT' : 'VND';
}

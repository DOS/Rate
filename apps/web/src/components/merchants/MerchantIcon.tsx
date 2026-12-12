import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';

export type MerchantIconName = 'shield' | 'box' | 'arrowDown' | 'alert';

/**
 * Compact 1em decorative icons scoped to `/merchants/[id]` (DOS/Rate#3741).
 * Uses CSS masks in `merchant-profile.module.css` so zero inline `<svg>` /
 * `<path>` nodes are emitted into SSR HTML or the RSC flight payload while
 * preserving `currentColor` theming and `aria-hidden="true"`.
 */
export function MerchantIcon({
  name,
  className,
}: {
  readonly name: MerchantIconName;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-i={name}
      className={className ? `${styles.ic} ${className}` : styles.ic}
    />
  );
}

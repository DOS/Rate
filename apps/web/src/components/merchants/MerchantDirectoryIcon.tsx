import styles from './MerchantDirectoryIcon.module.css';

export const MERCHANT_DIRECTORY_ICON_NAMES = [
  'arrowCounterclockwise',
  'boxSeam',
  'checkCircleFill',
  'funnel',
  'peopleFill',
  'robot',
  'search',
  'shield',
  'shieldCheck',
  'shieldExclamation',
  'sortDown',
] as const;

export type MerchantDirectoryIconName =
  (typeof MERCHANT_DIRECTORY_ICON_NAMES)[number];

/**
 * Compact 1em CSS-masked decorative icons scoped to `/merchants` (DOS/Rate#3857).
 * Uses `mask-image` / `-webkit-mask-image` with `background-color: currentColor`
 * so zero inline `<svg>` nodes or `react-icons/bs` runtime chunks ship to the
 * browser while preserving `aria-hidden="true"` and theme color inheritance.
 */
export function MerchantDirectoryIcon({
  name,
  className,
}: {
  readonly name: MerchantDirectoryIconName;
  readonly className?: string;
}) {
  const classes =
    [styles.icon, className].filter(Boolean).join(' ') || undefined;
  return <span aria-hidden="true" data-icon={name} className={classes} />;
}

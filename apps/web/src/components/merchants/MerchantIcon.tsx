export type MerchantIconName = 'shield' | 'box' | 'arrowDown' | 'alert';

/**
 * Compact 16x16 decorative SVG icons scoped to `/merchants/[id]` (DOS/Rate#3741).
 * Replaces bulky `react-icons/bs` paths (up to 1.1 KB raw per icon, emitted
 * twice in HTML + RSC flight payload) while preserving crisp visual meaning
 * and `aria-hidden="true"`.
 */
export function MerchantIcon({
  name,
  className,
}: {
  readonly name: MerchantIconName;
  readonly className?: string;
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {name === 'shield' ? (
        <>
          <path d="M8 1.5 2.5 3.8v4c0 3.3 2.3 5.8 5.5 6.7 3.2-.9 5.5-3.4 5.5-6.7v-4z" />
          <path d="m5.5 8 1.8 1.8 3.2-3.3" />
        </>
      ) : name === 'box' ? (
        <>
          <path d="M8 1.8 2.2 4.8v6.4L8 14.2l5.8-3V4.8z" />
          <path d="M2.2 4.8 8 7.8l5.8-3M8 7.8v6.4" />
        </>
      ) : name === 'arrowDown' ? (
        <>
          <circle cx="8" cy="8" r="6.2" />
          <path d="M8 5v6m0 0-2.4-2.4M8 11l2.4-2.4" />
        </>
      ) : (
        <>
          <path d="M8 2 1.8 13.2h12.4z" />
          <path d="M8 6.2v3.3m0 2h.01" />
        </>
      )}
    </svg>
  );
}

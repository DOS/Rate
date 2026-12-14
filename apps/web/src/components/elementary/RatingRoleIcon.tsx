export type RatingRoleKind = 'user' | 'expert';

export interface RatingRoleIconProps {
  readonly kind: RatingRoleKind;
  /** Render muted gray styling when the associated rating is unrated/empty. */
  readonly muted?: boolean;
  readonly className?: string;
}

const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_CHAR_GLOBAL_RE, '');
  return cleaned.trim().length > 0 ? cleaned : undefined;
}

const USER_PATH = 'M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6m-5 6a5 5 0 0 1 10 0z';
const EXPERT_PATH =
  'M8 1 1 4.5 8 8l6-3V10h1V4.5zM3.5 7.4v3.1a4.5 3 0 0 0 9 0V7.4L8 9.6z';

/**
 * Compact 18x18 role icon chip shown before buyer or expert 5-star rows
 * (DOS/Rate#3838), matching the Product Detail .rate-pdv-role-ico visual
 * language (green person silhouette for buyers, indigo graduation cap for
 * experts, muted gray when unrated). Pure inline SVG with zero client JS.
 */
export default function RatingRoleIcon({
  kind,
  muted = false,
  className,
}: RatingRoleIconProps) {
  const safeKind: RatingRoleKind = kind === 'expert' ? 'expert' : 'user';
  const isMuted = muted === true;
  const safeClassName = sanitizeOptionalText(className);
  const classes = [
    'rate-role-ico',
    safeKind === 'expert' ? 'is-expert' : 'is-user',
    isMuted ? 'is-muted' : undefined,
    safeClassName,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <svg
      className={classes}
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d={safeKind === 'expert' ? EXPERT_PATH : USER_PATH} />
    </svg>
  );
}

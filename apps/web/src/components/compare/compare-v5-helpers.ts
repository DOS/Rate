/**
 * Pure helpers for Compare V5 interactive polish (DOS/Rate#3723):
 * - Progressive spec-group row slicing (bounded DOM + hidden count)
 * - Floating sticky comparison header visibility bounds
 * - Synchronized horizontal scroll offset computation
 */

export const INITIAL_VISIBLE_SPEC_ROWS = 8;
export const DEFAULT_STICKY_MIN_VISIBLE_MATRIX_PX = 120;
export const DEFAULT_STICKY_ELEVATION_THRESHOLD_PX = 24;
export const DEFAULT_STICKY_NAV_MIN_HEIGHT_PX = 44;
export const DEFAULT_STICKY_NAV_MAX_HEIGHT_PX = 120;
export const DEFAULT_STICKY_NAV_MIN_TOP_PX = -8;
export const DEFAULT_STICKY_NAV_MAX_TOP_PX = 1;

export interface StickyNavbarRectLike {
  readonly top: number;
  readonly bottom: number;
  readonly height: number;
}

/**
 * Resolves the exact pixel `top` offset for the floating sticky comparison
 * dock so it sits flush against the bottom edge of the pinned site navbar with
 * zero subpixel or negative-offset gap (`.header-fixed` sets `top: -1px !important`,
 * so `rect.bottom` is 1px less than `rect.height`, DOS/Rate#7238). Floors the
 * measured value so fractional heights tuck beneath the higher-z-index navbar
 * rather than exposing a seam of underlying table rows.
 */
export function computeStickyDockTopOffset(params: {
  readonly navRect: StickyNavbarRectLike | null | undefined;
  readonly viewportWidth: number;
  readonly minHeightPx?: number;
  readonly maxHeightPx?: number;
}): number {
  const {
    navRect,
    viewportWidth,
    minHeightPx = DEFAULT_STICKY_NAV_MIN_HEIGHT_PX,
    maxHeightPx = DEFAULT_STICKY_NAV_MAX_HEIGHT_PX,
  } = params;
  const fallback =
    Number.isFinite(viewportWidth) && viewportWidth >= 992 ? 73 : 64;
  if (!navRect) return fallback;

  const { top, bottom, height } = navRect;
  const isPinnedAtTop =
    Number.isFinite(top) &&
    Number.isFinite(bottom) &&
    top >= DEFAULT_STICKY_NAV_MIN_TOP_PX &&
    top <= DEFAULT_STICKY_NAV_MAX_TOP_PX &&
    bottom >= minHeightPx &&
    bottom <= maxHeightPx;

  if (isPinnedAtTop) {
    return Math.floor(bottom);
  }

  if (
    Number.isFinite(height) &&
    height >= minHeightPx &&
    height <= maxHeightPx
  ) {
    return Math.floor(height);
  }

  return fallback;
}

export interface ProgressiveSpecGroupLike<TRow = unknown> {
  readonly rows: readonly TRow[];
}

export interface ProgressiveSpecSliceResult<
  TGroup extends ProgressiveSpecGroupLike,
> {
  readonly groups: TGroup[];
  readonly totalRows: number;
  readonly shownRows: number;
  readonly hiddenRows: number;
  readonly isCollapsible: boolean;
}

/**
 * Slices spec groups down to `maxInitialRows` total rows when collapsed so the
 * comparison matrix stays scannable and DOM size stays bounded, while keeping
 * group headers aligned with their visible rows.
 */
export function sliceProgressiveSpecGroups<
  TGroup extends ProgressiveSpecGroupLike,
>(
  groups: readonly TGroup[],
  expanded: boolean,
  maxInitialRows = INITIAL_VISIBLE_SPEC_ROWS
): ProgressiveSpecSliceResult<TGroup> {
  if (!Array.isArray(groups) || groups.length === 0) {
    return {
      groups: [],
      totalRows: 0,
      shownRows: 0,
      hiddenRows: 0,
      isCollapsible: false,
    };
  }

  const limit =
    Number.isFinite(maxInitialRows) && maxInitialRows > 0
      ? Math.floor(maxInitialRows)
      : INITIAL_VISIBLE_SPEC_ROWS;

  let totalRows = 0;
  for (const group of groups) {
    if (group && Array.isArray(group.rows)) {
      totalRows += group.rows.length;
    }
  }

  const isCollapsible = totalRows > limit;

  if (expanded || !isCollapsible) {
    return {
      groups: groups.filter(
        (group) => group && Array.isArray(group.rows) && group.rows.length > 0
      ),
      totalRows,
      shownRows: totalRows,
      hiddenRows: 0,
      isCollapsible,
    };
  }

  const sliced: TGroup[] = [];
  let remaining = limit;
  let shownRows = 0;

  for (const group of groups) {
    if (remaining <= 0) break;
    if (!group || !Array.isArray(group.rows) || group.rows.length === 0) {
      continue;
    }
    if (group.rows.length <= remaining) {
      sliced.push(group);
      shownRows += group.rows.length;
      remaining -= group.rows.length;
    } else {
      sliced.push({
        ...group,
        rows: group.rows.slice(0, remaining),
      });
      shownRows += remaining;
      remaining = 0;
    }
  }

  return {
    groups: sliced,
    totalRows,
    shownRows,
    hiddenRows: Math.max(0, totalRows - shownRows),
    isCollapsible: true,
  };
}

/**
 * Determines whether the floating sticky comparison header should be active
 * given the viewport positions of the header sentinel and matrix bottom.
 */
export function isStickyHeaderInRange(params: {
  readonly headerSentinelBottom: number;
  readonly matrixBottom: number;
  readonly navbarHeight: number;
  readonly minVisibleMatrixPx?: number;
}): boolean {
  const {
    headerSentinelBottom,
    matrixBottom,
    navbarHeight,
    minVisibleMatrixPx = DEFAULT_STICKY_MIN_VISIBLE_MATRIX_PX,
  } = params;
  if (
    !Number.isFinite(headerSentinelBottom) ||
    !Number.isFinite(matrixBottom) ||
    !Number.isFinite(navbarHeight) ||
    !Number.isFinite(minVisibleMatrixPx)
  ) {
    return false;
  }
  const safeNavbarHeight = Math.max(0, navbarHeight);
  const safeMinVisible = Math.max(0, minVisibleMatrixPx);
  return (
    headerSentinelBottom <= safeNavbarHeight &&
    matrixBottom > safeNavbarHeight + safeMinVisible
  );
}

export interface CompareStickyScrollState {
  readonly visible: boolean;
  readonly elevated: boolean;
  readonly progressPercent: number;
}

/**
 * Computes visibility, scroll-state elevation cue, and quantized reading
 * progress (0..100) for the floating sticky compare header from already-read
 * matrix bounding boxes (zero extra layout reads, DOS/Rate#4233).
 */
export function computeCompareStickyState(params: {
  readonly headerSentinelBottom: number;
  readonly matrixBottom: number;
  readonly navbarHeight: number;
  readonly minVisibleMatrixPx?: number;
  readonly elevationThresholdPx?: number;
}): CompareStickyScrollState {
  const {
    headerSentinelBottom,
    matrixBottom,
    navbarHeight,
    minVisibleMatrixPx = DEFAULT_STICKY_MIN_VISIBLE_MATRIX_PX,
    elevationThresholdPx = DEFAULT_STICKY_ELEVATION_THRESHOLD_PX,
  } = params;
  const visible = isStickyHeaderInRange({
    headerSentinelBottom,
    matrixBottom,
    navbarHeight,
    minVisibleMatrixPx,
  });
  if (!visible) {
    return { visible: false, elevated: false, progressPercent: 0 };
  }
  const safeNavbarHeight = Math.max(0, navbarHeight);
  const safeMinVisible = Math.max(0, minVisibleMatrixPx);
  const safeElevationThreshold = Number.isFinite(elevationThresholdPx)
    ? Math.max(0, elevationThresholdPx)
    : DEFAULT_STICKY_ELEVATION_THRESHOLD_PX;
  const elevated =
    headerSentinelBottom <= safeNavbarHeight - safeElevationThreshold;
  const traveled = Math.max(0, safeNavbarHeight - headerSentinelBottom);
  const totalSpan = Math.max(
    1,
    matrixBottom - safeMinVisible - headerSentinelBottom
  );
  const progressPercent = Math.min(
    100,
    Math.max(0, Math.round((traveled / totalSpan) * 100))
  );
  return { visible: true, elevated, progressPercent };
}

/**
 * Computes the synchronized horizontal scrollLeft offset between the
 * comparison matrix and the floating sticky header on narrow viewports.
 */
export function computeSyncedScrollLeft(
  sourceScrollLeft: number,
  sourceMaxScroll: number,
  targetMaxScroll: number
): number {
  if (
    !Number.isFinite(sourceScrollLeft) ||
    !Number.isFinite(sourceMaxScroll) ||
    !Number.isFinite(targetMaxScroll) ||
    sourceMaxScroll <= 0 ||
    targetMaxScroll <= 0
  ) {
    return 0;
  }
  const clampedSource = Math.min(
    Math.max(0, sourceScrollLeft),
    sourceMaxScroll
  );
  if (Math.abs(sourceMaxScroll - targetMaxScroll) <= 2) {
    return Math.round(Math.min(clampedSource, targetMaxScroll));
  }
  return Math.round((clampedSource / sourceMaxScroll) * targetMaxScroll);
}

/**
 * Counts populated summary verdict tiles so /compare adapts the grid column
 * count instead of leaving ~70% blank void when fewer than 4 winners exist
 * (DOS/Rate#6939).
 */
export function countCompareSummaryTiles(
  summary:
    | {
        readonly bestRated?: unknown;
        readonly highestMemory?: unknown;
        readonly bestBattery?: unknown;
        readonly lowestPrice?: unknown;
      }
    | null
    | undefined
): number {
  if (!summary) return 0;
  let count = 0;
  if (summary.bestRated) count += 1;
  if (summary.highestMemory) count += 1;
  if (summary.bestBattery) count += 1;
  if (summary.lowestPrice) count += 1;
  return count;
}

/**
 * Returns a balanced Tailwind grid class matching the actual number of summary
 * verdict tiles (1 -> full width, 2 -> 2 cols, 3 -> 3 cols, 4 -> 4 cols).
 */
export function resolveCompareSummaryGridClass(tileCount: number): string {
  if (tileCount <= 1) return 'grid grid-cols-1 gap-[12px]';
  if (tileCount === 2) return 'grid grid-cols-1 gap-[16px] md:grid-cols-2';
  if (tileCount === 3) return 'grid grid-cols-1 gap-[16px] md:grid-cols-3';
  return 'grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-4';
}

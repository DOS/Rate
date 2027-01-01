import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import type { LeaderboardHubCategoryPreview } from '@/lib/leaderboard-hub';

const MAX_HUB_PREVIEWS_RESPONSE_BYTES = 1_000_000;

/**
 * Fetches the full list of trimmed `/leaderboard` hub category previews on
 * demand with `redirect: 'error'` and bounded response reading (DOS/Rate#7082).
 */
export async function fetchAllLeaderboardHubPreviews(
  locale: string,
  signal: AbortSignal
): Promise<readonly LeaderboardHubCategoryPreview[] | null> {
  const response = await fetch(
    `/api/leaderboard-rows?view=hub&locale=${encodeURIComponent(locale)}`,
    {
      signal,
      redirect: 'error',
    }
  );
  if (!response.ok) {
    cancelUnreadResponseBody(response);
    return null;
  }
  const parsed = await readBoundedJsonResponse(
    response,
    MAX_HUB_PREVIEWS_RESPONSE_BYTES,
    signal
  );
  if (
    !parsed.ok ||
    !parsed.value ||
    typeof parsed.value !== 'object' ||
    !Object.hasOwn(parsed.value, 'previews')
  ) {
    return null;
  }
  const previews = (
    parsed.value as { previews?: readonly LeaderboardHubCategoryPreview[] }
  ).previews;
  return Array.isArray(previews) && previews.length > 0 ? previews : null;
}

import { expect, type Page } from '@playwright/test';

export function isLeaderboardPath(path: string): boolean {
  return new URL(path, 'http://localhost').pathname === '/leaderboard';
}

/**
 * Wait deterministically for /leaderboard (hub or deep-linked detail view)
 * without waitForLoadState('networkidle'), which can stall on background
 * prefetches or third-party image hosts on CI runners.
 */
export async function waitForLeaderboardReady(
  page: Page,
  path: string
): Promise<void> {
  const url = new URL(path, 'http://localhost');
  const isDetail = url.searchParams.has('cat');
  const view = isDetail
    ? page.getByTestId('leaderboard-detail-view')
    : page.getByTestId('leaderboard-hub-view');
  await expect(view).toBeVisible();
  await expect(page.getByTestId('leaderboard-hero')).toBeVisible();
  // Root hydration marker set by NavigationProgress in a client effect.
  await expect(page.locator('html')).toHaveAttribute(
    'data-nav-progress-ready',
    '1'
  );
  if (isDetail) {
    await expect(page.getByTestId('leaderboard-detail-loading')).toHaveCount(0);
  }
  await page.evaluate(() => document.fonts.ready);
}

/**
 * Wait for a route to be ready for E2E checks: deterministic readiness on
 * /leaderboard routes, and networkidle on all other routes.
 */
export async function waitForRouteReady(
  page: Page,
  path: string
): Promise<void> {
  if (isLeaderboardPath(path)) {
    await waitForLeaderboardReady(page, path);
    return;
  }
  await page.waitForLoadState('networkidle');
}

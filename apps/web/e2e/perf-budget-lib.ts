import { type Page, test } from '@playwright/test';
import { PERF_BUDGET_ANNOTATION } from './perf-budget-reporter';

// What a page transfers on a phone, measured from the browser's own network events
// (DOS/Rate#1496). Shared by the CI budget spec and the Production one (DOS/Rate#3071).
export type Kind = 'html' | 'js' | 'css' | 'prefetch';
export type Budget = Record<Kind, number>;

export const KB = 1024;

export type Transfer = { url: string; kind: Kind | 'other'; bytes: number };

/**
 * Every response the page loads, with its bytes on the wire (response
 * headers included, the same on every run), and how many tracked requests
 * are still loading.
 */
export async function recordTransfers(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const pending = new Map<string, Omit<Transfer, 'bytes'>>();
  const done: Transfer[] = [];
  cdp.on('Network.requestWillBeSent', (e) => {
    // The page never navigates here, so every RSC request is a prefetch,
    // with or without the next-router-prefetch header (a full prefetch
    // sends none).
    const kind: Transfer['kind'] =
      e.type === 'Document'
        ? 'html'
        : new URL(e.request.url).searchParams.has('_rsc')
          ? 'prefetch'
          : e.type === 'Script'
            ? 'js'
            : e.type === 'Stylesheet'
              ? 'css'
              : 'other';
    pending.set(e.requestId, { url: e.request.url, kind });
  });
  cdp.on('Network.loadingFinished', (e) => {
    const req = pending.get(e.requestId);
    pending.delete(e.requestId);
    if (req) done.push({ ...req, bytes: e.encodedDataLength });
  });
  cdp.on('Network.loadingFailed', (e) => {
    pending.delete(e.requestId);
  });
  const inFlight = () =>
    [...pending.values()].filter((r) => r.kind !== 'other').length;
  return { transfers: done, inFlight };
}

export function summary(transfers: Transfer[], kind: Kind) {
  const files = transfers.filter((t) => t.kind === kind);
  const total = files.reduce((sum, t) => sum + t.bytes, 0);
  const largest = [...files]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5)
    .map((t) => `${(t.bytes / KB).toFixed(1)} KB ${new URL(t.url).pathname}`)
    .join('\n  ');
  return { total, largest };
}

// DOS/Rate#2833: a passing run used to say nothing, so a page creeping toward
// its limit showed only when an unrelated PR failed. Each page records its
// sizes and budgets as test annotations; `perf-budget-reporter.ts` reads them
// at the end of the run and writes one headroom table (job step summary or
// output) and a warning for a page under 3% headroom.
export function recordHeadroom(
  name: string,
  budget: Budget,
  totals: Record<Kind, number>
) {
  for (const kind of ['html', 'js', 'css', 'prefetch'] as const) {
    test.info().annotations.push({
      type: PERF_BUDGET_ANNOTATION,
      description: JSON.stringify({
        page: name,
        kind,
        total: totals[kind],
        budget: budget[kind],
      }),
    });
  }
}

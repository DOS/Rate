import { devices, test } from '@playwright/test';

// TEMPORARY diagnostic for DOS/Rate#2830, removed before the PR is ready:
// lists every script the product page downloads on a phone, with its wire
// bytes, when it loaded and which libraries and modules its text contains.
const { defaultBrowserType: _, ...phone } = devices['Pixel 7'];
test.use(phone);

const MARKERS: Record<string, RegExp> = {
  sentry: /sentry/i,
  supabase: /supabase|PostgrestClient/,
  zod: /ZodError/,
  twMerge: /tailwind-merge|twMerge/,
  reactDom: /react-dom|scheduler/,
  nextIntl: /NextIntlClientProvider|IntlMessageFormat/,
  domainCore: /user_rating_weighted|low_value_coin_spam|competitor_sabotage/,
  radarOrOmnibus: /omnibus_30d_certified|fake_strikethrough_above_floor/,
  ratingCriteria: /expert_criteria_scores|criteria_weights|RATING_CRITERIA/,
  reviews: /review[_-]?depth|REVIEW_PLATFORM/,
  priceHistory: /price[-_]history/i,
  offersExplorer: /ProductOffersExplorer|offers-explorer/i,
  icons: /viewBox:"0 0 16 16"/,
};

test('product page script inventory', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const started = Date.now();
  const pending = new Map<string, { url: string; at: number }>();
  const rows: Array<{
    url: string;
    bytes: number;
    at: number;
    id: string;
  }> = [];
  cdp.on('Network.requestWillBeSent', (e) => {
    if (e.type === 'Script')
      pending.set(e.requestId, {
        url: e.request.url,
        at: Date.now() - started,
      });
  });
  cdp.on('Network.loadingFinished', (e) => {
    const req = pending.get(e.requestId);
    if (req)
      rows.push({
        url: req.url,
        bytes: e.encodedDataLength,
        at: req.at,
        id: e.requestId,
      });
  });
  let loadedAt = 0;
  page.on('load', () => {
    loadedAt = Date.now() - started;
  });
  await page.goto('/smartphones/iphone-16-pro-max-256gb');
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1500);

  rows.sort((a, b) => b.bytes - a.bytes);
  const total = rows.reduce((s, r) => s + r.bytes, 0);
  const lines: string[] = [
    `total ${(total / 1024).toFixed(1)} KB in ${rows.length} scripts, load event at ${loadedAt} ms`,
  ];
  for (const r of rows.slice(0, 30)) {
    let marks = '';
    try {
      const body = (await cdp.send('Network.getResponseBody', {
        requestId: r.id,
      })) as { body: string };
      marks = Object.entries(MARKERS)
        .filter(([, re]) => re.test(body.body))
        .map(([k]) => k)
        .join(',');
    } catch {
      marks = '(body unavailable)';
    }
    lines.push(
      `${(r.bytes / 1024).toFixed(1)} KB at ${r.at} ms ${r.at > loadedAt ? 'AFTER-LOAD' : 'before-load'} ${new URL(r.url).pathname.split('/').pop()} [${marks}]`
    );
  }
  for (const l of lines)
    process.stdout.write(`::warning title=js-inventory::${l}\n`);
});

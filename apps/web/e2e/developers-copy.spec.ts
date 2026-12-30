import { expect, test } from '@playwright/test';

// /developers is sentence case and drops internal jargon and stale counts in
// every locale (DOS/Rate#695).
const COPY = {
  vi: {
    title:
      'Rate API & Rate MCP Server - Tài liệu REST API v1 cho nhà phát triển | Rate',
    h1: 'Cổng nhà phát triển - Rate API & Rate MCP Server (REST API v1)',
  },
  en: {
    title:
      'Rate API & Rate MCP Server - REST API v1 docs for developers | Rate',
    h1: 'Developer portal - Rate API & Rate MCP Server (REST API v1)',
  },
};

for (const [locale, copy] of Object.entries(COPY)) {
  test(`developers page copy is plain in ${locale}`, async ({
    page,
    baseURL,
  }) => {
    await page
      .context()
      .addCookies([{ name: 'NEXT_LOCALE', value: locale, url: baseURL ?? '' }]);
    expect((await page.goto('/developers'))?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page).toHaveTitle(copy.title);
    await expect(page.locator('h1')).toHaveText(copy.h1);
    await page.evaluate(() => {
      for (const details of document.querySelectorAll('details')) {
        details.open = true;
      }
    });
    await expect(page.locator('details:not([open])')).toHaveCount(0);
    const text = (await page.locator('body').innerText()).toLowerCase();
    for (const jargon of [
      'zero-strapi',
      'anti-detect',
      'zero-trust',
      'telemetry',
      '15 rest api',
      'next.js 16',
      'postgresql 17',
    ]) {
      expect(text).not.toContain(jargon);
    }
  });
}

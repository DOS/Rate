import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// Light and dark theme (DOS/Rate#1435): the page follows the system until the
// visitor picks a theme in the toggle; the choice is kept, and it is on
// <html> before the body is parsed, so the first paint already has it.
const PRODUCT = '/smartphones/iphone-16-pro-max-256gb';

// Records the first data-bs-theme value <html> gets and whether <body>
// existed at that moment. Init scripts run before the page's own scripts.
async function watchFirstTheme(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __firstTheme?: { theme: string | null; bodyParsed: boolean };
    };
    // <html> does not exist yet when an init script runs: watch the whole
    // document, so its attribute is seen once the parser creates it.
    new MutationObserver((_, observer) => {
      const theme = document.documentElement.getAttribute('data-bs-theme');
      if (theme && !w.__firstTheme) {
        w.__firstTheme = { theme, bodyParsed: document.body !== null };
        observer.disconnect();
      }
    }).observe(document, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-bs-theme'],
    });
  });
}

const firstTheme = (page: Page) =>
  page.evaluate(
    () =>
      (
        window as unknown as {
          __firstTheme?: { theme: string | null; bodyParsed: boolean };
        }
      ).__firstTheme
  );

for (const colorScheme of ['light', 'dark'] as const) {
  test(`with no choice the page follows a ${colorScheme} system, before the body`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    await watchFirstTheme(page);
    await page.goto('/');
    expect(await firstTheme(page)).toEqual({
      theme: colorScheme,
      bodyParsed: false,
    });
    await expect(page.locator('html')).toHaveAttribute(
      'data-bs-theme',
      colorScheme
    );
  });
}

test('the toggle choice is kept and applied before the body on the next page', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(PRODUCT);
  // On desktop, theme selection lives inside the compact User Menu (#6987).
  const userMenuTrigger = page.getByTestId('navbar-user-menu-trigger');
  await expect(userMenuTrigger).toHaveAttribute('aria-expanded', 'false');
  await expect(async () => {
    if ((await userMenuTrigger.getAttribute('aria-expanded')) !== 'true') {
      await userMenuTrigger.click();
    }
    await expect(userMenuTrigger).toHaveAttribute('aria-expanded', 'true', {
      timeout: 500,
    });
  }).toPass();
  await expect(page.getByTestId('user-menu-theme-system')).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await page.getByTestId('user-menu-theme-dark').click();
  await expect(page.getByTestId('user-menu-theme-dark')).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'dark');
  const darkBg = await page.evaluate(
    () => getComputedStyle(document.body).backgroundColor
  );

  // The next page load: dark although the system is light, set before the
  // body is parsed (no flash of the light theme), and the same canvas.
  await watchFirstTheme(page);
  await page.goto('/');
  expect(await firstTheme(page)).toEqual({ theme: 'dark', bodyParsed: false });
  expect(
    await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
  ).toBe(darkBg);

  // Back to the system choice: the choice is dropped and light follows.
  const nextTrigger = page.getByTestId('navbar-user-menu-trigger');
  await expect(async () => {
    if ((await nextTrigger.getAttribute('aria-expanded')) !== 'true') {
      await nextTrigger.click();
    }
    await expect(nextTrigger).toHaveAttribute('aria-expanded', 'true', {
      timeout: 500,
    });
  }).toPass();
  await expect(page.getByTestId('user-menu-theme-dark')).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await page.getByTestId('user-menu-theme-system').click();
  await expect(page.getByTestId('user-menu-theme-system')).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'light');
  expect(
    await page.evaluate(() => localStorage.getItem('rate-theme'))
  ).toBeNull();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'light');
});

test('the phone menu offers the three themes by name', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.locator('.nav-toggle').click();
  const toggle = page.locator('#rate-nav-menu').getByTestId('theme-toggle');
  await expect(toggle).toBeVisible();
  await expect(toggle.getByRole('button')).toHaveText([
    'Sáng',
    'Tối',
    'Theo hệ thống',
  ]);
  await toggle.getByRole('button', { name: 'Tối' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'dark');
});

// The theme script runs before paint on every page, so the nonce policy of a page
// rendered per request allows it by hash: the hash in the policy must be the
// script's own. Cached pages get `'unsafe-inline'` instead (DOS/Rate#1348).
test('the theme script is allowed by its CSP hash', async ({ request }) => {
  const res = await request.get('/inspect');
  const policy = res.headers()['content-security-policy'] ?? '';
  const html = await res.text();
  // The one inline script that sets the theme, wherever <head> puts it.
  const script = html.match(/<script>([^<]*data-bs-theme[^<]*)<\/script>/)?.[1];
  expect(script).toContain('data-bs-theme');
  const hash = createHash('sha256').update(script!).digest('base64');
  expect(policy).toContain(`'sha256-${hash}'`);
});

test('the theme script of a cached page is allowed by its CSP', async ({
  request,
}) => {
  const res = await request.get('/');
  const policy = res.headers()['content-security-policy'] ?? '';
  expect(await res.text()).toMatch(/<script>[^<]*data-bs-theme[^<]*<\/script>/);
  expect(policy).toMatch(/script-src 'self' 'unsafe-inline';/);
});

// The page brightness of a computed background color (0 black, 255 white).
const brightness = (color: string) => {
  const [r, g, b] = (color.match(/\d+(\.\d+)?/g) ?? []).map(Number);
  return 0.299 * (r ?? 0) + 0.587 * (g ?? 0) + 0.114 * (b ?? 0);
};

// The footer follows the theme like the rest of the page (DOS/Rate#1461).
for (const colorScheme of ['light', 'dark'] as const) {
  test(`the footer is ${colorScheme} on the ${colorScheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto('/faq');
    await expect(page.locator('html')).toHaveAttribute(
      'data-bs-theme',
      colorScheme
    );
    const bg = await page
      .locator('footer.skin-dark-footer')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    if (colorScheme === 'light') expect(brightness(bg)).toBeGreaterThan(200);
    else expect(brightness(bg)).toBeLessThan(60);
  });
}

// The content pages' heroes and the API table head follow the theme too
// (DOS/Rate#1522): light ground and dark heading on light, obsidian on dark.
const CONTENT_PAGES = [
  '/developers',
  '/faq',
  '/about-us',
  '/contact-us',
  '/privacy-policy',
];
for (const colorScheme of ['light', 'dark'] as const) {
  test(`the content page heroes are ${colorScheme} on the ${colorScheme} theme`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme });
    for (const path of CONTENT_PAGES) {
      await page.goto(path);
      await expect(page.locator('html')).toHaveAttribute(
        'data-bs-theme',
        colorScheme
      );
      const [bg, ink] = await page
        .locator('h1')
        .evaluate((h1) => [
          getComputedStyle(h1.closest('section') ?? h1).backgroundColor,
          getComputedStyle(h1).color,
        ]);
      if (colorScheme === 'light') {
        expect(brightness(bg), path).toBeGreaterThan(200);
        expect(brightness(ink), path).toBeLessThan(60);
      } else {
        expect(brightness(bg), path).toBeLessThan(60);
        expect(brightness(ink), path).toBeGreaterThan(200);
      }
    }
    if (colorScheme === 'light') {
      await page.goto('/developers');
      const head = await page
        .locator('thead th')
        .first()
        .evaluate((th) => getComputedStyle(th).backgroundColor);
      expect(brightness(head)).toBeGreaterThan(200);
    }
  });
}

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  // No theme script: no attribute, and one consistent light page, heroes
  // and footer included (DOS/Rate#1461).
  test('the page is light throughout, heroes and footer included', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/');
    expect(
      await page.evaluate(() =>
        document.documentElement.getAttribute('data-bs-theme')
      )
    ).toBeNull();
    for (const selector of [
      'body',
      '.hero-header',
      'footer.skin-dark-footer',
    ]) {
      const bg = await page
        .locator(selector)
        .first()
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      // The light hero paints its wash over a light base color; the dark
      // one is a gradient with no base color (transparent).
      expect(brightness(bg), selector).toBeGreaterThan(200);
    }
  });
});

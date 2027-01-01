import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const TWO_PHONES =
  '/compare?slugs=iphone-16-pro-max-256gb,samsung-galaxy-s25-ultra-256gb';
const FOUR_PHONES =
  '/compare?slugs=iphone-16-pro-max-256gb,samsung-galaxy-s25-ultra-256gb,e2e-review-reply-phone,e2e-variant-phone-128gb';
const VERSUS_PAIR =
  '/compare/iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb';

test.describe('Compare V5 (DOS/Rate#3723)', () => {
  test('empty /compare auto-seeds top 3 published items and preserves explicit cleared state', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const res = await page.goto('/compare', { waitUntil: 'load' });
    expect(res?.status()).toBe(200);

    const headerRemoves = page.locator('table thead .rate-remove-target');
    await expect(headerRemoves.first()).toBeVisible();
    const initialCount = await headerRemoves.count();
    expect(initialCount).toBeGreaterThanOrEqual(2);
    expect(initialCount).toBeLessThanOrEqual(3);

    // Explicitly remove all seeded products; cleared state must persist cleanly
    // without snapping back to the auto-seeded defaults.
    for (let remaining = initialCount; remaining > 0; remaining -= 1) {
      await headerRemoves.first().click();
      await expect(headerRemoves).toHaveCount(remaining - 1);
    }

    await expect(page).toHaveURL(/empty=1/);
    const reseedBtn = page.getByTestId('compare-empty-seed-top3-btn');
    await expect(reseedBtn).toBeVisible();

    // Reloading the explicit empty URL preserves the empty state.
    await page.reload({ waitUntil: 'load' });
    await expect(reseedBtn).toBeVisible();
    await expect(headerRemoves).toHaveCount(0);

    // One-click top-3 CTA restores a live comparison immediately.
    await reseedBtn.click();
    await expect(headerRemoves).toHaveCount(initialCount);
  });

  test('progressive spec collapse bounds initial DOM and toggles cleanly via keyboard', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    expect((await page.goto(TWO_PHONES, { waitUntil: 'load' }))?.status()).toBe(
      200
    );

    const collapseWrap = page.locator('[data-collapsible-mode="fade"]').first();
    const toggleBtn = page.getByTestId('compare-spec-collapse-btn');
    await expect(collapseWrap).toHaveAttribute('data-spec-collapsed', 'true');
    await expect(toggleBtn).toBeVisible();
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');

    const controlsId = await toggleBtn.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    await expect(collapseWrap).toHaveAttribute('id', controlsId!);
    await expect(toggleBtn).toContainText(/\d+/);

    const collapsedRowCount = await page.locator('table tbody tr').count();
    expect(collapsedRowCount).toBeGreaterThan(0);

    // Expand with keyboard Enter.
    await toggleBtn.focus();
    await page.keyboard.press('Enter');
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(collapseWrap).toHaveAttribute('data-spec-collapsed', 'false');

    const expandedRowCount = await page.locator('table tbody tr').count();
    expect(expandedRowCount).toBeGreaterThan(collapsedRowCount);

    // Collapse back with keyboard Space.
    await toggleBtn.focus();
    await page.keyboard.press('Space');
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(collapseWrap).toHaveAttribute('data-spec-collapsed', 'true');
    await expect(page.locator('table tbody tr')).toHaveCount(collapsedRowCount);

    // Printing a collapsed comparison expands all filtered rows cleanly.
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('table tbody tr')).toHaveCount(expandedRowCount);
    await page.emulateMedia({ media: 'screen' });
    await expect(page.locator('table tbody tr')).toHaveCount(collapsedRowCount);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`floating sticky header appears on scroll in ${theme} mode with WCAG 2.2 AA & 5-star ratings only`, async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: 1280, height: 800 });
      expect(
        (await page.goto(TWO_PHONES, { waitUntil: 'load' }))?.status()
      ).toBe(200);
      await expect(page.locator('table thead')).toBeVisible();

      const stickyHeader = page.getByTestId('compare-sticky-header');
      await expect(stickyHeader).toHaveCount(0);

      // Wait for the hydrated CompareWorkspace to resolve ?slugs= before
      // expanding specs so the matrix spans multiple viewports (DOS/Rate#7101).
      await expect(
        page.locator('[data-compare-hub-hydrated="true"]')
      ).toBeVisible();
      const toggleBtn = page.getByTestId('compare-spec-collapse-btn');
      await expect(toggleBtn).toBeVisible();
      await toggleBtn.click();
      await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

      // Scroll midway down the comparison table so <thead> passes behind the navbar.
      await page.evaluate(() => {
        const thead = document.querySelector('table thead');
        if (!thead) return;
        const rect = thead.getBoundingClientRect();
        window.scrollTo({
          top: Math.max(0, window.scrollY + rect.bottom + 140),
          behavior: 'instant',
        });
      });

      await expect(stickyHeader).toBeVisible();
      const box = await stickyHeader.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height).toBeGreaterThan(56);
      expect(box!.height).toBeLessThanOrEqual(136);

      // Strictly 5-star ratings, zero /10 strings, and zero horizontal overflow.
      await expect(stickyHeader).not.toContainText(/\/\s*10\b/);
      const stickyCols = stickyHeader.getByTestId('compare-sticky-col');
      await expect(stickyCols).toHaveCount(2);

      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      );
      expect(overflow).toBeLessThanOrEqual(1);

      // WCAG 2.2 AA axe scan while sticky header is visible.
      const { violations } = await new AxeBuilder({ page })
        .include('[data-testid="compare-sticky-header"]')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      const summary = violations.map(
        (v) =>
          `${v.impact} ${v.id}: ${v.nodes
            .slice(0, 3)
            .map((n) => n.target.join(' '))
            .join(' | ')}`
      );
      expect(summary).toEqual([]);

      // Removing a product from the sticky header drops that column cleanly.
      await stickyCols
        .last()
        .getByRole('button', { name: /^(Xóa|Remove) / })
        .click();
      await expect(page.locator('table thead .rate-remove-target')).toHaveCount(
        1
      );
    });
  }

  test('narrow viewport (375px) keeps 44px touch targets and scrolls sticky header without document overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    expect((await page.goto('/compare', { waitUntil: 'load' }))?.status()).toBe(
      200
    );
    await expect(page.locator('table thead')).toBeVisible();

    const toggleBtn = page.getByTestId('compare-spec-collapse-btn');
    if (await toggleBtn.isVisible()) {
      const toggleBox = await toggleBtn.boundingBox();
      expect(toggleBox).not.toBeNull();
      expect(toggleBox!.height).toBeGreaterThanOrEqual(44);
      await toggleBtn.click();
    }

    await page.evaluate(() => {
      const thead = document.querySelector('table thead');
      if (!thead) return;
      const rect = thead.getBoundingClientRect();
      window.scrollTo({
        top: Math.max(0, window.scrollY + rect.bottom + 120),
        behavior: 'instant',
      });
    });

    const stickyHeader = page.getByTestId('compare-sticky-header');
    await expect(stickyHeader).toBeVisible();

    // Preserve 44x44px touch target on sticky remove button.
    const removeBox = await stickyHeader
      .getByRole('button', { name: /^(Xóa|Remove) / })
      .first()
      .boundingBox();
    expect(removeBox).not.toBeNull();
    expect(removeBox!.width).toBeGreaterThanOrEqual(44);
    expect(removeBox!.height).toBeGreaterThanOrEqual(44);

    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);

    // Sticky track must overflow horizontally on 375px with 3 cards and scroll cleanly.
    const stickyMetrics = await page.evaluate(() => {
      const stickyScroll = document.querySelector<HTMLElement>(
        '[data-testid="compare-sticky-scroll"]'
      );
      if (!stickyScroll) return null;
      const max = stickyScroll.scrollWidth - stickyScroll.clientWidth;
      stickyScroll.scrollLeft = Math.min(180, max);
      return { max, afterScrollLeft: stickyScroll.scrollLeft };
    });
    expect(stickyMetrics).not.toBeNull();
    expect(stickyMetrics!.max).toBeGreaterThan(40);
    expect(stickyMetrics!.afterScrollLeft).toBeGreaterThan(0);
  });

  test('overflowing desktop table (992px, 4 items) synchronizes horizontal scroll in both directions', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 992, height: 820 });
    expect(
      (await page.goto(FOUR_PHONES, { waitUntil: 'load' }))?.status()
    ).toBe(200);
    await expect(page.locator('table thead .rate-remove-target')).toHaveCount(
      4
    );

    const toggleBtn = page.getByTestId('compare-spec-collapse-btn');
    if (await toggleBtn.isVisible()) {
      await toggleBtn.click();
    }

    await page.evaluate(() => {
      const thead = document.querySelector('table thead');
      if (!thead) return;
      const rect = thead.getBoundingClientRect();
      window.scrollTo({
        top: Math.max(0, window.scrollY + rect.bottom + 140),
        behavior: 'instant',
      });
    });

    const stickyHeader = page.getByTestId('compare-sticky-header');
    await expect(stickyHeader).toBeVisible();

    const syncResult = await page.evaluate(async () => {
      const tableWrap = document.querySelector<HTMLElement>(
        '[data-slot="table-container"]'
      );
      const stickyScroll = document.querySelector<HTMLElement>(
        '[data-testid="compare-sticky-scroll"]'
      );
      if (!tableWrap || !stickyScroll) return null;
      const tableMax = tableWrap.scrollWidth - tableWrap.clientWidth;
      const stickyMax = stickyScroll.scrollWidth - stickyScroll.clientWidth;

      // Forward sync: table -> sticky
      tableWrap.scrollLeft = tableMax;
      tableWrap.dispatchEvent(new Event('scroll'));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const stickyAfterForward = stickyScroll.scrollLeft;

      // Reverse sync: sticky -> table
      stickyScroll.scrollLeft = 0;
      stickyScroll.dispatchEvent(new Event('scroll'));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const tableAfterReverse = tableWrap.scrollLeft;

      return {
        tableMax,
        stickyMax,
        stickyAfterForward,
        tableAfterReverse,
      };
    });

    expect(syncResult).not.toBeNull();
    expect(syncResult!.tableMax).toBeGreaterThanOrEqual(16);
    expect(syncResult!.stickyMax).toBeGreaterThanOrEqual(16);
    expect(syncResult!.stickyAfterForward).toBeGreaterThan(10);
    expect(syncResult!.tableAfterReverse).toBeLessThanOrEqual(2);
  });

  test('1v1 matchup switcher on /compare/[versus] transitions smoothly and keeps selects synced', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    expect(
      (await page.goto(VERSUS_PAIR, { waitUntil: 'load' }))?.status()
    ).toBe(200);

    const switcher = page.getByTestId('versus-matchup-switcher');
    if ((await switcher.count()) === 0) {
      test.skip(true, 'Fewer than 2 same-category peers seeded');
      return;
    }

    const selectB = switcher.locator('select').nth(1);
    const currentB = await selectB.inputValue();
    const alternateValue = await selectB.evaluate((el, cur) => {
      const select = el as HTMLSelectElement;
      for (const opt of Array.from(select.options)) {
        if (!opt.disabled && opt.value && opt.value !== cur) {
          return opt.value;
        }
      }
      return null;
    }, currentB);

    if (!alternateValue) {
      test.skip(true, 'No alternate peer available for switcher transition');
      return;
    }

    await selectB.selectOption(alternateValue);
    const submitBtn = switcher.locator('button[type="submit"]');
    await expect(submitBtn).toBeEnabled();

    const prevUrl = page.url();
    await submitBtn.click();
    await expect(page).not.toHaveURL(prevUrl, { timeout: 15_000 });
    await expect(switcher).toHaveAttribute('data-switching', 'false', {
      timeout: 15_000,
    });

    // Synced select controls reflect the newly navigated matchup cleanly.
    const nextSelectValues = await switcher
      .locator('select')
      .evaluateAll((els) => els.map((e) => (e as HTMLSelectElement).value));
    expect(nextSelectValues).toContain(alternateValue);
    await expect(page.locator('main')).not.toContainText(/\/\s*10\b/);
  });
});

import { expect, test } from '@playwright/test';

// Regression guard for DOS/Rate#3798, updated by DOS/Rate#6940:
// Default `section { padding-block: clamp(2rem, 4vw, 3.25rem); }` must live
// inside `@layer bootstrap-reboot` so Tailwind padding utilities on <section>
// elements win cleanly without `!`, while unstyled <section> elements still
// receive the balanced fluid vertical fallback.
const PRODUCT = '/smartphones/iphone-16-pro-max-256gb';

test('product detail hero section and social signals card compute balanced Tailwind padding on mobile and desktop', async ({
  page,
}) => {
  // Mobile viewport: hero card uses p-[16px] (16px on all 4 sides).
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileRes = await page.goto(PRODUCT);
  expect(mobileRes?.status()).toBe(200);

  const heroCard = page.getByTestId('pdv-hero-card');
  await expect(heroCard).toBeVisible();

  const mobileHeroPadding = await heroCard.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      top: parseFloat(cs.paddingTop),
      right: parseFloat(cs.paddingRight),
      bottom: parseFloat(cs.paddingBottom),
      left: parseFloat(cs.paddingLeft),
    };
  });
  expect(mobileHeroPadding).toEqual({
    top: 16,
    right: 16,
    bottom: 16,
    left: 16,
  });

  // SocialSignalsCard <section> uses p-[16px] without `!`.
  const socialCard = page.getByTestId('social-signals-card');
  await expect(socialCard).toBeVisible();
  const socialPadding = await socialCard.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      top: parseFloat(cs.paddingTop),
      right: parseFloat(cs.paddingRight),
      bottom: parseFloat(cs.paddingBottom),
      left: parseFloat(cs.paddingLeft),
    };
  });
  expect(socialPadding).toEqual({
    top: 16,
    right: 16,
    bottom: 16,
    left: 16,
  });

  // Desktop viewport: hero card upgrades to md:p-[24px] (24px on all 4 sides).
  await page.setViewportSize({ width: 1280, height: 900 });
  const desktopHeroPadding = await heroCard.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      top: parseFloat(cs.paddingTop),
      right: parseFloat(cs.paddingRight),
      bottom: parseFloat(cs.paddingBottom),
      left: parseFloat(cs.paddingLeft),
    };
  });
  expect(desktopHeroPadding).toEqual({
    top: 24,
    right: 24,
    bottom: 24,
    left: 24,
  });

  // Unstyled <section> inherits padding-block: clamp(2rem, 4vw, 3.25rem) from
  // @layer bootstrap-reboot (4vw at 1280px = 51.2px).
  const legacyPadding = await page.evaluate(() => {
    const el = document.createElement('section');
    document.body.appendChild(el);
    const cs = getComputedStyle(el);
    const result = {
      top: parseFloat(cs.paddingTop),
      right: parseFloat(cs.paddingRight),
      bottom: parseFloat(cs.paddingBottom),
      left: parseFloat(cs.paddingLeft),
    };
    el.remove();
    return result;
  });
  expect(legacyPadding.top).toBeCloseTo(51.2, 1);
  expect(legacyPadding.bottom).toBeCloseTo(51.2, 1);
  expect(legacyPadding.right).toBe(0);
  expect(legacyPadding.left).toBe(0);
});

test('leaderboard main section preserves horizontal Tailwind padding', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const res = await page.goto('/leaderboard');
  expect(res?.status()).toBe(200);

  const mainSection = page.locator(
    '[data-testid="leaderboard-hero"] + section'
  );
  await expect(mainSection).toBeVisible();

  const mobilePadding = await mainSection.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      top: parseFloat(cs.paddingTop),
      right: parseFloat(cs.paddingRight),
      bottom: parseFloat(cs.paddingBottom),
      left: parseFloat(cs.paddingLeft),
    };
  });
  expect(mobilePadding).toEqual({
    top: 0,
    right: 12,
    bottom: 0,
    left: 12,
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  const desktopPadding = await mainSection.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      top: parseFloat(cs.paddingTop),
      right: parseFloat(cs.paddingRight),
      bottom: parseFloat(cs.paddingBottom),
      left: parseFloat(cs.paddingLeft),
    };
  });
  expect(desktopPadding).toEqual({
    top: 0,
    right: 16,
    bottom: 0,
    left: 16,
  });
});

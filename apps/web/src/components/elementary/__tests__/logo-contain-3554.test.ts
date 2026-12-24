/**
 * DOS/Rate#3554: official logos (and every other catalogue picture) are shown whole, never cropped,
 * and on a light neutral ground on the dark theme. A logo is a wordmark: `object-cover` would cut it.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ProductImage from '../ProductImage';

const srcRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === '__tests__' || name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const files = walk(srcRoot);

test('#3554 ProductImage marks its picture so the dark theme can give it a light ground', () => {
  const html = renderToStaticMarkup(
    React.createElement(ProductImage, {
      src: 'https://bank.vn/logo.png',
      alt: 'Bank',
      fallback: React.createElement('span', null, 'x'),
    })
  );
  assert.match(html, /<img[^>]*data-rate-image=""/);
});

const PLACE_COVER_ALLOWLIST = new Set([
  '/components/leaderboard/LeaderboardExplorer.tsx',
  '/components/leaderboard/LeaderboardHubSsrFacade.tsx',
  '/components/leaderboard/LeaderboardHubShell.tsx',
  '/components/product/ProductCard.tsx',
  '/components/product/ProductHeroGallery.tsx',
]);

test('#3554 no component that draws a catalogue picture crops non-place items with object-cover', () => {
  const offenders = files
    .filter((f) => f.endsWith('.tsx'))
    .filter((f) => {
      const rel = f.slice(srcRoot.length).replace(/\\/g, '/');
      const text = readFileSync(f, 'utf8');
      const drawsMasterPicture =
        /ProductImage|ThumbImage|thumbnail_url|thumbnail\b/.test(text) &&
        /<img|<ProductImage/.test(text);
      if (!drawsMasterPicture || !/object-cover/.test(text)) return false;
      if (PLACE_COVER_ALLOWLIST.has(rel)) {
        // DOS/Rate#4734: place cover photos may use object-cover only when
        // gated on the canonical place-category helper and keeping object-contain
        // for hardware/electronics/logos.
        const gatedOnPlaceHelper = /isPlaceCategorySlug|isPlaceHeroCover/.test(
          text
        );
        const preservesContain = /object-contain/.test(text);
        return !(gatedOnPlaceHelper && preservesContain);
      }
      return true;
    })
    .map((f) => f.slice(srcRoot.length).replace(/\\/g, '/'));
  assert.deepEqual(offenders, []);
});

test('#3554 the card, hero and gallery picture rules contain, and the dark theme backs every picture', () => {
  const scss = (name: string): string =>
    readFileSync(join(srcRoot, 'app', 'style', 'scss', name), 'utf8');
  const rule = (text: string, selector: string): string => {
    const at = text.indexOf(selector);
    assert.ok(at >= 0, `${selector} missing`);
    return text.slice(at, at + 700);
  };
  const productCardCss = readFileSync(
    join(srcRoot, 'components', 'product', 'product-card.css'),
    'utf8'
  );
  assert.match(
    rule(productCardCss, '.rate-product-card-media-link img {'),
    /object-fit: contain/
  );
  assert.match(
    rule(scss('_product.scss'), '.rate-pdv-media {'),
    /object-fit: contain/
  );
  assert.match(
    rule(scss('_theme.scss'), 'img[data-rate-image]'),
    /background-color: #ffffff/
  );
});

test('#3554 the chain branch tile shows the logo whole', () => {
  const text = readFileSync(
    join(srcRoot, 'components', 'item', 'ChainBranchesSection.tsx'),
    'utf8'
  );
  assert.match(text, /data-rate-image=""/);
  assert.match(text, /max-h-full max-w-full object-contain/);
  assert.doesNotMatch(text, /object-cover/);
});

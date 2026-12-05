import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  CACHED_DETAIL_PAGE_SEGMENTS,
  CACHED_STATIC_PAGE_SEGMENTS,
  isCachedPagePath,
} from '../csp-routes';

// DOS/Rate#1348: a cached (ISR or static) page has no CSP nonce in its HTML, so the
// proxy must not send it a nonce policy. This test keeps the route lists in step with
// the page files: `force-dynamic` pages render per request, every other page is cached.

const localeDir = join(import.meta.dirname, '..', '..', 'app', '[locale]');
const pageFile = (dir: string) => join(localeDir, dir, 'page.tsx');
const isForceDynamic = (file: string) =>
  /export const dynamic = ['"]force-dynamic['"]/.test(
    readFileSync(file, 'utf8')
  );

function main() {
  console.log('🧪 CSP cached-page routes suite (DOS/Rate#1348)');

  // Classification by example.
  for (const p of [
    '/',
    '/about-us',
    '/about-us/',
    '/ABOUT-US',
    '/vi/about-us',
    '/en',
    '/cs/faq',
    '/leaderboard',
    '/merchants',
    '/merchants/anker.vn',
    '/smartphones/apple-iphone-17-pro-max',
    '/en/smartphones/apple-iphone-17-pro-max/',
    '/compare/iphone-16-vs-iphone-17',
    '/real-estate-projects/some-project',
  ]) {
    assert.equal(isCachedPagePath(p), true, `${p} is cached`);
  }
  for (const p of [
    '/smartphones',
    '/en/smartphones',
    '/inspect',
    '/deals',
    '/compare',
    '/tvs',
    '/smartphones/a/b',
    '/smartphones//a',
    '//smartphones',
    '/unknown-page',
    '/unknown/slug',
    '/about-us/team',
    '/api/v1/rate/health',
    '',
    'smartphones/a',
  ]) {
    assert.equal(
      isCachedPagePath(p),
      false,
      `${p || '(empty)'} is per request`
    );
  }
  for (const bad of [undefined, null, 7, {}, [], '/'.repeat(600)]) {
    assert.equal(
      isCachedPagePath(bad),
      false,
      `${String(bad).slice(0, 8)} is not a path`
    );
  }
  // A locale-looking word that is not a locale is a segment like any other.
  assert.equal(isCachedPagePath('/viet'), false);
  assert.equal(isCachedPagePath('/english-centers/x'), true);

  // No duplicates in the lists.
  for (const list of [
    CACHED_STATIC_PAGE_SEGMENTS,
    CACHED_DETAIL_PAGE_SEGMENTS,
  ]) {
    assert.equal(new Set(list).size, list.length);
  }

  // The lists match the page files.
  const topDirs = readdirSync(localeDir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() && d.name !== '__tests__' && d.name !== 'components'
    )
    .map((d) => d.name);
  const pagesWithPage = topDirs.filter((d) => existsSync(pageFile(d)));
  assert.ok(pagesWithPage.length > 30, 'the page directories were found');

  const expectedStatic = pagesWithPage
    .filter((d) => !isForceDynamic(pageFile(d)))
    .sort();
  assert.deepEqual(
    [...CACHED_STATIC_PAGE_SEGMENTS].sort(),
    expectedStatic,
    'single-segment cached pages = the pages that are not force-dynamic'
  );
  for (const d of pagesWithPage.filter((d) => isForceDynamic(pageFile(d)))) {
    assert.equal(
      isCachedPagePath(`/${d}`),
      false,
      `/${d} is force-dynamic: per request`
    );
  }
  assert.equal(existsSync(join(localeDir, 'page.tsx')), true);
  assert.equal(
    isForceDynamic(join(localeDir, 'page.tsx')),
    false,
    'the home page is cached'
  );

  const expectedDetail = topDirs
    .filter((d) =>
      readdirSync(join(localeDir, d), { withFileTypes: true }).some(
        (e) =>
          e.isDirectory() &&
          /^\[[^\]]+\]$/.test(e.name) &&
          existsSync(join(localeDir, d, e.name, 'page.tsx'))
      )
    )
    .sort();
  assert.deepEqual(
    [...CACHED_DETAIL_PAGE_SEGMENTS].sort(),
    expectedDetail,
    'every /<segment>/[param] page is listed as cached'
  );
  for (const d of expectedDetail) {
    for (const entry of readdirSync(join(localeDir, d), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory() || !/^\[[^\]]+\]$/.test(entry.name)) continue;
      const file = join(localeDir, d, entry.name, 'page.tsx');
      if (existsSync(file)) {
        assert.equal(
          isForceDynamic(file),
          false,
          `${d}/${entry.name} must be cached`
        );
      }
      // No deeper page under a detail page, which the 2-segment rule would not cover.
      const deeper = readdirSync(join(localeDir, d, entry.name), {
        withFileTypes: true,
      }).filter((e) => e.isDirectory() && e.name !== '__tests__');
      assert.deepEqual(
        deeper.map((e) => e.name),
        [],
        `${d}/${entry.name} has no nested route`
      );
    }
  }

  console.log('✅ CSP cached-page routes suite passed (DOS/Rate#1348)');
}

main();

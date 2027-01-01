import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  fetchCompareCategoryProducts,
  fetchCompareSelectionFromApi,
  hasCompareUrlSelectionParams,
  parseCompareUrlSelection,
  shouldShowCompareCategoryErrorBanner,
} from '../CompareWorkspace';
import {
  CACHED_STATIC_PAGE_SEGMENTS,
  isCachedPagePath,
} from '@/lib/csp-routes';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

describe('DOS/Rate#7080: /compare ISR hub & client URL selection sync', () => {
  it('parses canonical, legacy @variant, variant.* hints, and edge-case URL selection queries safely', () => {
    assert.deepEqual(parseCompareUrlSelection(''), {
      slugs: [],
      variantHints: Object.create(null),
      category: null,
      hasExplicitEmpty: false,
      hasSelectionParams: false,
      selectionKey: '',
      rawPreset: null,
      rawWeights: null,
    });
    assert.equal(hasCompareUrlSelectionParams('?utm_source=ads&ref=1'), false);
    assert.equal(hasCompareUrlSelectionParams('?empty=false'), false);
    assert.equal(hasCompareUrlSelectionParams('?cat=not-a-category'), false);

    assert.deepEqual(
      parseCompareUrlSelection('?slugs=iphone-16-pro,galaxy-s25-ultra'),
      {
        slugs: ['iphone-16-pro', 'galaxy-s25-ultra'],
        variantHints: Object.create(null),
        category: null,
        hasExplicitEmpty: false,
        hasSelectionParams: true,
        selectionKey: 'slugs:iphone-16-pro,galaxy-s25-ultra',
        rawPreset: null,
        rawWeights: null,
      }
    );

    const catWithPreset = parseCompareUrlSelection(
      '?cat=laptops&preset=study_work'
    );
    assert.equal(catWithPreset.category, 'laptops');
    assert.equal(catWithPreset.rawPreset, 'study_work');
    assert.equal(catWithPreset.rawWeights, null);

    const hinted = parseCompareUrlSelection(
      '?slugs=acme@1024gb,e2e-solo-phone&variant.acme@1024gb=acme-retail-1tb'
    );
    assert.deepEqual(hinted.slugs, ['acme@1024gb', 'e2e-solo-phone']);
    assert.equal(hinted.variantHints['variant.acme@1024gb'], 'acme-retail-1tb');
    assert.equal(
      hinted.selectionKey,
      'slugs:acme@1024gb,e2e-solo-phone|variant.acme@1024gb=acme-retail-1tb'
    );

    // Caps at 4 unique valid tokens and rejects unsafe keys
    const capped = parseCompareUrlSelection(
      '?slugs=a@128gb,a@128gb,b,c,d,e,__proto__,bad/slug'
    );
    assert.deepEqual(capped.slugs, ['a@128gb', 'b', 'c', 'd']);

    // category takes precedence over cat
    const catPrecedence = parseCompareUrlSelection(
      '?cat=tablets&category=laptops'
    );
    assert.equal(catPrecedence.category, 'laptops');
    assert.equal(catPrecedence.selectionKey, 'cat:laptops');

    // empty=1 / empty=true clears defaults when slugs is absent
    const emptyCat = parseCompareUrlSelection('?cat=earbuds&empty=1');
    assert.equal(emptyCat.hasExplicitEmpty, true);
    assert.equal(emptyCat.category, 'earbuds');
    assert.equal(emptyCat.selectionKey, 'empty:earbuds');

    // slugs wins over empty=1
    const slugsOverEmpty = parseCompareUrlSelection('?slugs=a,b&empty=1');
    assert.equal(slugsOverEmpty.hasExplicitEmpty, false);
    assert.deepEqual(slugsOverEmpty.slugs, ['a', 'b']);

    // Rejects control chars and non-URL inputs
    assert.equal(hasCompareUrlSelectionParams('?slugs=bad%00slug'), false);
    assert.equal(hasCompareUrlSelectionParams({} as unknown), false);
  });

  it('fetches server-resolved compare selection with variant hints and distinguishes empty vs error', async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    try {
      globalThis.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit
      ) => {
        calls.push({ url: String(input), init });
        return new Response(
          JSON.stringify({
            ok: true,
            products: [
              {
                id: 'id-1',
                slug: 'acme-retail-1tb',
                name: 'Acme Phone 1TB',
                brand: 'Acme',
                metadata: { category_slug: 'smartphones' },
              },
            ],
            itemSlugBySlug: { 'acme-retail-1tb': 'acme-phone' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      const res = await fetchCompareSelectionFromApi(
        ['acme@1024gb', 'e2e-solo-phone'],
        { 'variant.acme@1024gb': 'acme-retail-1tb' },
        'vi',
        new AbortController().signal
      );
      assert.equal(res.status, 'ok');
      if (res.status === 'ok') {
        assert.equal(res.products.length, 1);
        assert.equal(res.products[0]!.slug, 'acme-retail-1tb');
        assert.deepEqual(res.itemSlugBySlug, {
          'acme-retail-1tb': 'acme-phone',
        });
      }
      assert.equal(calls.length, 1);
      assert.ok(calls[0]!.url.startsWith('/api/compare-selection?'));
      assert.ok(
        calls[0]!.url.includes('variant.acme%401024gb=acme-retail-1tb')
      );
      assert.equal(calls[0]!.init?.redirect, 'error');

      // Confirmed empty result (unresolved slug) -> status: 'ok', products: []
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({ ok: true, products: [], itemSlugBySlug: null }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )) as typeof fetch;
      const emptyRes = await fetchCompareSelectionFromApi(
        ['e2e-does-not-exist'],
        {},
        'en',
        new AbortController().signal
      );
      assert.deepEqual(emptyRes, {
        status: 'ok',
        products: [],
        itemSlugBySlug: null,
      });

      // Server 503 -> status: 'error' (never disguised as empty)
      globalThis.fetch = (async () =>
        new Response('unavailable', { status: 503 })) as typeof fetch;
      const errRes = await fetchCompareSelectionFromApi(
        ['acme-retail-1tb'],
        {},
        'en',
        new AbortController().signal
      );
      assert.deepEqual(errRes, { status: 'error' });

      // Aborted signal -> status: 'aborted'
      const aborted = new AbortController();
      aborted.abort();
      const abortRes = await fetchCompareSelectionFromApi(
        ['acme-retail-1tb'],
        {},
        'en',
        aborted.signal
      );
      assert.deepEqual(abortRes, { status: 'aborted' });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('fetches category candidates with redirect: error and validates payload', async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    try {
      globalThis.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit
      ) => {
        calls.push({ url: String(input), init });
        return new Response(
          JSON.stringify({
            ok: true,
            data: [
              {
                id: 'id-1',
                slug: 'macbook-air-m4',
                name: 'MacBook Air M4',
                brand: 'Apple',
                metadata: { category_slug: 'laptops' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      const controller = new AbortController();
      const catRes = await fetchCompareCategoryProducts(
        'laptops',
        'vi',
        controller.signal
      );
      assert.equal(catRes.status, 'ok');
      if (catRes.status === 'ok') {
        assert.equal(catRes.products.length, 1);
        assert.equal(catRes.products[0]!.slug, 'macbook-air-m4');
      }
      assert.equal(calls.length, 1);
      assert.match(
        calls[0]!.url,
        /^\/api\/v1\/rate\/products\?category=laptops&limit=50&locale=vi/
      );
      assert.equal(calls[0]!.init?.redirect, 'error');

      // Non-OK response returns error status (never disguised as empty category)
      globalThis.fetch = (async () =>
        new Response('error', { status: 503 })) as typeof fetch;
      const errRows = await fetchCompareCategoryProducts(
        'laptops',
        'en',
        new AbortController().signal
      );
      assert.deepEqual(errRows, { status: 'error' });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('wires /compare into ISR cached routes, keeps URL sync stable, and preserves ?cat= tray restore', () => {
    assert.ok(CACHED_STATIC_PAGE_SEGMENTS.includes('compare'));
    assert.equal(isCachedPagePath('/compare'), true);
    assert.equal(isCachedPagePath('/en/compare'), true);
    assert.equal(isCachedPagePath('/cs/compare/'), true);

    const comparePageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/compare/page.tsx'),
      'utf8'
    );
    const workspaceSrc = readFileSync(
      join(webSrcDir, 'components/compare/CompareWorkspace.tsx'),
      'utf8'
    );
    assert.match(comparePageSrc, /export const revalidate = 600;/);
    assert.doesNotMatch(
      comparePageSrc,
      /export const dynamic = 'force-dynamic'/
    );
    assert.doesNotMatch(comparePageSrc, /\bsearchParams\b/);
    assert.match(workspaceSrc, /CompareUrlSelectionSync/);
    assert.match(workspaceSrc, /data-testid="compare-url-selection-error"/);
    assert.match(workspaceSrc, /data-testid="compare-url-selection-loading"/);
    assert.match(workspaceSrc, /fetchCompareSelectionFromApi/);
    assert.match(workspaceSrc, /hadNonEmptySelection/);
    assert.match(
      workspaceSrc,
      /lastHandledUrlSelectionKeyRef\.current = null;/
    );
    assert.match(
      workspaceSrc,
      /showWeightSliders,\s*isUrlSelectionPending,\s*urlSelectionError,\s*\]\);/
    );
    assert.match(
      workspaceSrc,
      /const nextCat = selection\.category \?\? initialCategoryRef\.current;/
    );
    const lazySrc = readFileSync(
      join(webSrcDir, 'components/compare/LazyCompareHubWorkspace.tsx'),
      'utf8'
    );
    assert.match(lazySrc, /CompareHubUrlParamsObserver/);
    assert.match(lazySrc, /hasCompareHubUrlParams\(searchKey\)/);
    assert.match(
      workspaceSrc,
      /if \(layout !== 'compare' \|\| isUrlSelectionPending\) return;/
    );
    assert.match(
      workspaceSrc,
      /const hasExplicitUrlSlugsOrEmpty = Boolean\([\s\S]*?urlSelection\.slugs\.length > 0 \|\| urlSelection\.hasExplicitEmpty/
    );
    assert.doesNotMatch(comparePageSrc, /[\u2013\u2014]/);
    assert.doesNotMatch(
      readFileSync(fileURLToPath(import.meta.url), 'utf8'),
      /[\u2013\u2014]/
    );
  });

  it('suppresses category error banner when local defaults exist (DOS/Rate#7090)', () => {
    assert.equal(shouldShowCompareCategoryErrorBanner('error', 0), true);
    assert.equal(shouldShowCompareCategoryErrorBanner('error', 1), false);
    assert.equal(shouldShowCompareCategoryErrorBanner('error', 2), false);
    assert.equal(shouldShowCompareCategoryErrorBanner('error', 3), false);
    assert.equal(shouldShowCompareCategoryErrorBanner('ok', 0), false);
    assert.equal(shouldShowCompareCategoryErrorBanner('aborted', 0), false);

    const workspaceSrc = readFileSync(
      join(webSrcDir, 'components/compare/CompareWorkspace.tsx'),
      'utf8'
    );
    assert.match(
      workspaceSrc,
      /shouldShowCompareCategoryErrorBanner\(\s*catResult\.status,\s*localDefaults\.length\s*\)/
    );
  });
});

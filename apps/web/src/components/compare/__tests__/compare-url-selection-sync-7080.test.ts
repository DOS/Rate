import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  fetchCompareCategoryProducts,
  hasCompareUrlSelectionParams,
  parseCompareUrlSelection,
} from '../CompareWorkspace';
import {
  CACHED_STATIC_PAGE_SEGMENTS,
  isCachedPagePath,
} from '@/lib/csp-routes';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

describe('DOS/Rate#7080: /compare ISR hub & client URL selection sync', () => {
  it('parses canonical and edge-case URL selection queries safely', () => {
    assert.deepEqual(parseCompareUrlSelection(''), {
      slugs: [],
      category: null,
      hasExplicitEmpty: false,
      hasSelectionParams: false,
      selectionKey: '',
    });
    assert.equal(hasCompareUrlSelectionParams('?utm_source=ads&ref=1'), false);
    assert.equal(hasCompareUrlSelectionParams('?empty=false'), false);
    assert.equal(hasCompareUrlSelectionParams('?cat=not-a-category'), false);

    assert.deepEqual(
      parseCompareUrlSelection('?slugs=iphone-16-pro,galaxy-s25-ultra'),
      {
        slugs: ['iphone-16-pro', 'galaxy-s25-ultra'],
        category: null,
        hasExplicitEmpty: false,
        hasSelectionParams: true,
        selectionKey: 'slugs:iphone-16-pro,galaxy-s25-ultra',
      }
    );

    // Caps at 4 unique valid tokens and preserves legacy @variant tokens
    assert.deepEqual(
      parseCompareUrlSelection(
        '?slugs=a@128gb,a@128gb,b,c,d,e,__proto__,bad/slug'
      ),
      {
        slugs: ['a@128gb', 'b', 'c', 'd'],
        category: null,
        hasExplicitEmpty: false,
        hasSelectionParams: true,
        selectionKey: 'slugs:a@128gb,b,c,d',
      }
    );

    // category takes precedence over cat
    assert.deepEqual(
      parseCompareUrlSelection('?cat=tablets&category=laptops'),
      {
        slugs: [],
        category: 'laptops',
        hasExplicitEmpty: false,
        hasSelectionParams: true,
        selectionKey: 'cat:laptops',
      }
    );

    assert.deepEqual(parseCompareUrlSelection('?cat=laptops'), {
      slugs: [],
      category: 'laptops',
      hasExplicitEmpty: false,
      hasSelectionParams: true,
      selectionKey: 'cat:laptops',
    });

    // empty=1 / empty=true clears defaults when slugs is absent
    assert.deepEqual(parseCompareUrlSelection('?cat=earbuds&empty=1'), {
      slugs: [],
      category: 'earbuds',
      hasExplicitEmpty: true,
      hasSelectionParams: true,
      selectionKey: 'empty:earbuds',
    });
    assert.deepEqual(parseCompareUrlSelection('?empty=TRUE'), {
      slugs: [],
      category: null,
      hasExplicitEmpty: true,
      hasSelectionParams: true,
      selectionKey: 'empty:',
    });

    // slugs wins over empty=1
    assert.deepEqual(parseCompareUrlSelection('?slugs=a,b&empty=1'), {
      slugs: ['a', 'b'],
      category: null,
      hasExplicitEmpty: false,
      hasSelectionParams: true,
      selectionKey: 'slugs:a,b',
    });

    // Rejects control chars and lone surrogates
    assert.equal(hasCompareUrlSelectionParams('?slugs=bad%00slug'), false);
    assert.equal(hasCompareUrlSelectionParams({} as unknown), false);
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
      const rows = await fetchCompareCategoryProducts(
        'laptops',
        'vi',
        controller.signal
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.slug, 'macbook-air-m4');
      assert.equal(calls.length, 1);
      assert.match(
        calls[0]!.url,
        /^\/api\/v1\/rate\/products\?category=laptops&limit=50&locale=vi/
      );
      assert.equal(calls[0]!.init?.redirect, 'error');

      // Aborted signal performs zero fetches
      const abortedController = new AbortController();
      abortedController.abort();
      const abortedRows = await fetchCompareCategoryProducts(
        'laptops',
        'vi',
        abortedController.signal
      );
      assert.deepEqual(abortedRows, []);
      assert.equal(calls.length, 1);

      // Non-OK response fails closed to empty array
      globalThis.fetch = (async () =>
        new Response('error', { status: 503 })) as typeof fetch;
      const errRows = await fetchCompareCategoryProducts(
        'laptops',
        'en',
        new AbortController().signal
      );
      assert.deepEqual(errRows, []);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('wires /compare into ISR cached routes and prevents tray-restore from clobbering URL params', () => {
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
    assert.match(
      workspaceSrc,
      /hasCompareUrlSelectionParams\(window\.location\.search\)/
    );
    assert.doesNotMatch(comparePageSrc, /[\u2013\u2014]/);
    assert.doesNotMatch(
      readFileSync(fileURLToPath(import.meta.url), 'utf8'),
      /[\u2013\u2014]/
    );
  });
});

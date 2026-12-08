import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { SITE_URL } from '@/lib/seo';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

type TranslationStub = (opts: {
  locale: string;
  namespace: string;
}) => Promise<(key: string) => string>;

function extractJsonLdScripts(html: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const regex = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;
  let match = regex.exec(html);
  while (match !== null) {
    results.push(JSON.parse(match[1]!) as Record<string, unknown>);
    match = regex.exec(html);
  }
  return results;
}

describe('Versus page and StaticPageJsonLd breadcrumb SEO (DOS/Rate#3296)', () => {
  it('verifies compare/[versus]/page.tsx emits BreadcrumbList via buildBreadcrumbListNode alongside itemListSchema', () => {
    const versusSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/compare/[versus]/page.tsx'),
      'utf8'
    );

    assert.match(
      versusSrc,
      /import\s*\{[^}]*\bbuildBreadcrumbListNode\b[^}]*\}\s*from\s*'@\/lib\/seo';/,
      'compare/[versus]/page.tsx must import buildBreadcrumbListNode from @/lib/seo'
    );
    assert.ok(
      versusSrc.includes("import JsonLd from '@/components/seo/JsonLd';"),
      'compare/[versus]/page.tsx must import JsonLd'
    );
    assert.ok(
      versusSrc.includes('const itemListSchema = buildVersusItemListSchema('),
      'compare/[versus]/page.tsx must build itemListSchema'
    );
    assert.ok(
      versusSrc.includes('const breadcrumbNode = buildBreadcrumbListNode(['),
      'compare/[versus]/page.tsx must build breadcrumbNode via buildBreadcrumbListNode'
    );
    assert.ok(
      versusSrc.includes('item: SITE_URL') &&
        versusSrc.includes('item: `${SITE_URL}/compare`') &&
        versusSrc.includes('item: absoluteUrl(canonicalPath)'),
      'compare/[versus]/page.tsx must use canonical URLs for Home, Compare, and versus page'
    );
    assert.ok(
      versusSrc.includes("'@context': _itemListContext") &&
        versusSrc.includes("'@graph':") &&
        versusSrc.includes('<JsonLd data={structuredData} />'),
      'compare/[versus]/page.tsx must emit both breadcrumbNode and itemListNode via <JsonLd />'
    );
    assert.ok(
      versusSrc.includes('HOME_BREADCRUMB_FALLBACK') &&
        versusSrc.includes('COMPARE_BREADCRUMB_FALLBACK') &&
        versusSrc.includes('safeNavLabel('),
      'compare/[versus]/page.tsx must guard breadcrumb translation lookups with localized fallbacks'
    );
  });

  it('hardens StaticPageJsonLd against throwing translations, lone surrogates, control chars, and supports optional breadcrumbItems', async () => {
    const mod = Module as unknown as {
      _load: (
        request: string,
        parent: NodeModule | null,
        isMain: boolean
      ) => unknown;
    };
    const origLoad = mod._load;

    let stubGetTranslations: TranslationStub = async () => (key: string) => key;

    mod._load = function patchedLoad(
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) {
      if (request === 'next-intl/server') {
        return {
          getTranslations: (opts: { locale: string; namespace: string }) =>
            stubGetTranslations(opts),
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { default: StaticPageJsonLd } = await import('../StaticPageJsonLd');

      // 1. Omitting breadcrumbItems keeps single WebPage JSON-LD without @graph.
      stubGetTranslations = async () => (key: string) =>
        key === 'title' ? 'About Rate.vn' : 'Independent reviews in Vietnam';

      const plainHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type: 'AboutPage',
          path: '/about-us',
          namespace: 'staticPages',
          titleKey: 'title',
          descriptionKey: 'desc',
        })
      );
      const plainScripts = extractJsonLdScripts(plainHtml);
      assert.equal(plainScripts.length, 1);
      assert.equal(plainScripts[0]!['@type'], 'AboutPage');
      assert.equal('@graph' in plainScripts[0]!, false);
      assert.equal(plainScripts[0]!.name, 'About Rate.vn');
      assert.equal(
        plainScripts[0]!.description,
        'Independent reviews in Vietnam'
      );

      // 2. Throwing getTranslations never crashes SSR and falls back safely.
      stubGetTranslations = async () => {
        throw new Error('missing locale bundle');
      };

      const fallbackHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'vi',
          type: 'WebPage',
          path: '/privacy-policy',
          namespace: 'missingNamespace',
          titleKey: 'missingTitle',
          descriptionKey: 'missingDesc',
          breadcrumb: true,
        })
      );
      const fallbackScripts = extractJsonLdScripts(fallbackHtml);
      assert.equal(fallbackScripts.length, 1);
      const fallbackGraph = fallbackScripts[0]!['@graph'] as Array<
        Record<string, unknown>
      >;
      assert.equal(Array.isArray(fallbackGraph), true);
      assert.equal(fallbackGraph.length, 2);
      assert.equal(fallbackGraph[0]!['@type'], 'BreadcrumbList');
      assert.deepEqual(fallbackGraph[0]!.itemListElement, [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Trang chủ',
          item: SITE_URL,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Rate.vn',
          item: `${SITE_URL}/privacy-policy`,
        },
      ]);
      assert.equal(fallbackGraph[1]!.name, 'Rate.vn');
      assert.equal(fallbackGraph[1]!.description, '');

      // 3. Throwing individual key lookup never crashes SSR.
      stubGetTranslations = async () => (key: string) => {
        if (key === 'title') throw new Error('missing title key');
        return 'Safe description';
      };

      const partialThrowHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type: 'WebPage',
          path: '/contact-us',
          namespace: 'staticPages',
          titleKey: 'title',
          descriptionKey: 'desc',
        })
      );
      const partialDoc = extractJsonLdScripts(partialThrowHtml)[0]!;
      assert.equal(partialDoc.name, 'Rate.vn');
      assert.equal(partialDoc.description, 'Safe description');

      // 4. Lone UTF-16 surrogates and control chars are sanitized on name, description, and breadcrumbs.
      const loneHigh = String.fromCharCode(0xd800);
      const loneLow = String.fromCharCode(0xdc00);
      const bellChar = String.fromCharCode(0x0007);
      const nulChar = String.fromCharCode(0x0000);
      stubGetTranslations = async () => (key: string) =>
        key === 'title'
          ? `About${loneHigh} Rate${nulChar}\t.vn${loneLow}`
          : `Clean${bellChar}\nDescription${loneHigh}`;

      const sanitizedHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type: 'AboutPage',
          path: '/about-us',
          namespace: 'staticPages',
          titleKey: 'title',
          descriptionKey: 'desc',
          breadcrumbItems: [
            { name: `Home${loneHigh}`, url: '/' },
            { name: `About${bellChar} Us${loneLow}`, url: '/about-us' },
            { name: 'Untrusted', url: 'https://evil.example/phish' },
          ],
        })
      );
      const sanitizedScripts = extractJsonLdScripts(sanitizedHtml);
      assert.equal(sanitizedScripts.length, 1);
      const sanitizedGraph = sanitizedScripts[0]!['@graph'] as Array<
        Record<string, unknown>
      >;
      assert.equal(sanitizedGraph.length, 2);
      assert.equal(sanitizedGraph[0]!['@type'], 'BreadcrumbList');
      assert.equal('@context' in sanitizedGraph[0]!, false);
      assert.equal('@context' in sanitizedGraph[1]!, false);
      assert.deepEqual(sanitizedGraph[0]!.itemListElement, [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Home',
          item: SITE_URL,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'About Us',
          item: `${SITE_URL}/about-us`,
        },
      ]);
      assert.equal(sanitizedGraph[1]!.name, 'About Rate .vn');
      assert.equal(sanitizedGraph[1]!.description, 'Clean Description');

      // 5. Empty breadcrumbItems array keeps plain pageSchema without @graph.
      const emptyCrumbsHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type: 'WebPage',
          path: '/inspect',
          namespace: 'inspect',
          titleKey: 'title',
          descriptionKey: 'desc',
          breadcrumbItems: [],
        })
      );
      const emptyCrumbsDoc = extractJsonLdScripts(emptyCrumbsHtml)[0]!;
      assert.equal(emptyCrumbsDoc['@type'], 'WebPage');
      assert.equal('@graph' in emptyCrumbsDoc, false);

      // 6. Hostile inputs: prototype-key locale ('toString'), unsafe path,
      //    dangerous breadcrumb URL schemes/credentials, revoked Proxies,
      //    throwing getters, and sparse arrays never crash SSR or leak payloads.
      stubGetTranslations = async () => {
        throw new Error('missing bundle');
      };

      const protoLocaleHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'toString',
          type: 'WebPage',
          path: '/about-us',
          namespace: 'staticPages',
          titleKey: 'title',
          descriptionKey: 'desc',
          breadcrumb: true,
        })
      );
      const protoLocaleGraph = extractJsonLdScripts(protoLocaleHtml)[0]![
        '@graph'
      ] as Array<Record<string, unknown>>;
      assert.equal(Array.isArray(protoLocaleGraph), true);
      assert.deepEqual(protoLocaleGraph[0]!.itemListElement, [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Home',
          item: SITE_URL,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Rate.vn',
          item: `${SITE_URL}/about-us`,
        },
      ]);

      // Hostile path (protocol-relative) defaults to '/' so auto-breadcrumb is omitted.
      const badPathHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: null as unknown as string,
          type: 'WebPage',
          path: '//evil.example/phish',
          namespace: 'staticPages',
          titleKey: 'title',
          descriptionKey: 'desc',
          breadcrumb: true,
        })
      );
      const badPathDoc = extractJsonLdScripts(badPathHtml)[0]!;
      assert.equal('@graph' in badPathDoc, false);
      assert.equal(badPathDoc.url, `${SITE_URL}/`);

      // Dangerous URL schemes, credentials, coalesced surrogate + NUL, and oversized URLs are dropped.
      const throwingEntry = {};
      Object.defineProperty(throwingEntry, 'name', {
        enumerable: true,
        get() {
          throw new Error('boom name');
        },
      });
      Object.defineProperty(throwingEntry, 'url', {
        enumerable: true,
        get() {
          throw new Error('boom url');
        },
      });
      const revokedItem = Proxy.revocable(
        { name: 'Revoked', url: '/revoked' },
        {}
      );
      revokedItem.revoke();

      const hostileItemsHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type: 'WebPage',
          path: '/about-us',
          namespace: 'staticPages',
          titleKey: 'title',
          descriptionKey: 'desc',
          breadcrumbItems: [
            { name: 'Home', url: '/' },
            { name: 'JS', url: 'javascript:alert(1)' },
            { name: 'Data', url: 'data:text/html,<script>alert(1)</script>' },
            { name: 'VB', url: 'vbscript:msgbox(1)' },
            { name: 'File', url: 'file:///etc/passwd' },
            { name: 'Creds', url: 'http://user:pass@rate.vn/secret' },
            { name: 'Oversized', url: `/${'a'.repeat(2100)}` },
            {
              name: 'Coalesce',
              url: `${loneHigh}${nulChar}${loneLow}`,
            },
            throwingEntry as unknown as { name: string; url: string },
            revokedItem.proxy,
            { name: 'About', url: '/about-us' },
          ],
        })
      );
      const hostileItemsGraph = extractJsonLdScripts(hostileItemsHtml)[0]![
        '@graph'
      ] as Array<Record<string, unknown>>;
      assert.equal(Array.isArray(hostileItemsGraph), true);
      assert.deepEqual(hostileItemsGraph[0]!.itemListElement, [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Home',
          item: SITE_URL,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'About',
          item: `${SITE_URL}/about-us`,
        },
      ]);

      // Revoked Proxy as breadcrumbItems never crashes SSR.
      const revokedArray = Proxy.revocable([{ name: 'Home', url: '/' }], {});
      revokedArray.revoke();
      const revokedArrayHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type: 'WebPage',
          path: '/about-us',
          namespace: 'staticPages',
          titleKey: 'title',
          descriptionKey: 'desc',
          breadcrumbItems: revokedArray.proxy,
        })
      );
      const revokedArrayDoc = extractJsonLdScripts(revokedArrayHtml)[0]!;
      assert.equal(revokedArrayDoc['@type'], 'WebPage');
      assert.equal('@graph' in revokedArrayDoc, false);

      // Sparse array with huge length iterates only own integer keys cleanly without hanging.
      const sparseItems = new Array<{ name: string; url: string }>(1_000_000);
      sparseItems[0] = { name: 'Home', url: '/' };
      sparseItems[999_999] = { name: 'Sparse Leaf', url: '/about-us' };
      const sparseHtml = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type: 'WebPage',
          path: '/about-us',
          namespace: 'staticPages',
          titleKey: 'title',
          descriptionKey: 'desc',
          breadcrumbItems: sparseItems,
        })
      );
      const sparseGraph = extractJsonLdScripts(sparseHtml)[0]![
        '@graph'
      ] as Array<Record<string, unknown>>;
      assert.equal(Array.isArray(sparseGraph), true);
      assert.deepEqual(sparseGraph[0]!.itemListElement, [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Home',
          item: SITE_URL,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Sparse Leaf',
          item: `${SITE_URL}/about-us`,
        },
      ]);
    } finally {
      mod._load = origLoad;
    }
  });
});

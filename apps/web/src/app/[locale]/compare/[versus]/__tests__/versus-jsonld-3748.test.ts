import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SITE_URL,
  buildBreadcrumbListNode,
  buildCompareVersusWebPageNode,
} from '@/lib/seo';
import { buildVersusItemListSchema } from '../page';

describe('Compare Versus JSON-LD summary ItemList & WebPage graph (DOS/Rate#3748, #1059)', () => {
  it('emits Google Summary Page ItemList with canonical cookie-only URLs and no embedded Product nodes', () => {
    const canonicalPath =
      '/compare/iphone-16-pro-max-vs-samsung-galaxy-s24-ultra';
    const schema = buildVersusItemListSchema(
      'iPhone 16 Pro Max',
      'Samsung Galaxy S24 Ultra',
      [
        {
          name: 'iPhone 16 Pro Max',
          product: {
            slug: 'iphone-16-pro-max-256gb',
            item_slug: 'iphone-16-pro-max',
            name: 'iPhone 16 Pro Max',
            model: 'iPhone 16 Pro Max',
            category_id: null,
            metadata: { category_slug: 'smartphones' },
            specifications: {},
          },
        },
        {
          name: 'Samsung Galaxy S24 Ultra',
          product: {
            slug: 'samsung-galaxy-s24-ultra-256gb',
            item_slug: 'samsung-galaxy-s24-ultra',
            name: 'Samsung Galaxy S24 Ultra',
            model: 'SM-S928B',
            category_id: null,
            metadata: { category_slug: 'smartphones' },
            specifications: {},
          },
        },
      ],
      canonicalPath
    );

    assert.equal('@context' in schema, false);
    assert.equal(schema['@type'], 'ItemList');
    assert.equal(schema['@id'], `${SITE_URL}${canonicalPath}#itemlist`);
    assert.equal(schema.name, 'iPhone 16 Pro Max vs Samsung Galaxy S24 Ultra');
    assert.equal(schema.numberOfItems, 2);
    assert.equal(schema.itemListElement.length, 2);

    const [first, second] = schema.itemListElement;
    assert.deepEqual(first, {
      '@type': 'ListItem',
      position: 1,
      name: 'iPhone 16 Pro Max',
      url: 'https://rate.vn/smartphones/iphone-16-pro-max',
    });
    assert.deepEqual(second, {
      '@type': 'ListItem',
      position: 2,
      name: 'Samsung Galaxy S24 Ultra',
      url: 'https://rate.vn/smartphones/samsung-galaxy-s24-ultra',
    });

    // Preserves DOS/Rate#1059 Summary Page contract (no nested ListItem.item or Product nodes)
    for (const el of schema.itemListElement) {
      assert.equal('item' in el, false);
      assert.equal(/\/(?:en|cs)\//.test(el.url), false);
    }
    assert.equal(JSON.stringify(schema).includes('"Product"'), false);

    // Pairs cleanly with BreadcrumbList + WebPage in @graph
    const breadcrumb = buildBreadcrumbListNode([
      { name: 'Home', item: SITE_URL },
      { name: 'Compare', item: `${SITE_URL}/compare` },
      {
        name: 'iPhone 16 Pro Max vs Samsung Galaxy S24 Ultra',
        item: `${SITE_URL}${canonicalPath}`,
      },
    ]);
    const webPage = buildCompareVersusWebPageNode({
      canonicalPath,
      name: 'iPhone 16 Pro Max vs Samsung Galaxy S24 Ultra',
      description: 'Side-by-side verified comparison on Rate.vn.',
      locale: 'en',
      mainEntityId: schema['@id'],
    });
    assert.ok(breadcrumb);
    assert.equal(webPage['@type'], 'WebPage');
    assert.equal(webPage['@id'], `${SITE_URL}${canonicalPath}#webpage`);
    assert.deepEqual(webPage.breadcrumb, {
      '@id': `${SITE_URL}${canonicalPath}#breadcrumb`,
    });
    assert.deepEqual(webPage.mainEntity, {
      '@id': `${SITE_URL}${canonicalPath}#itemlist`,
    });
  });

  it('handles places, banks, and services with canonical URLs and survives hostile/sparse inputs', () => {
    const entries = new Array<{
      name: string;
      product: {
        slug: string;
        name: string;
        model: string;
        category_id: string | null;
        metadata: Record<string, unknown>;
        specifications: Record<string, unknown>;
      };
    }>(4);
    entries[0] = {
      name: 'Phở 10 \uD800 Lý Quốc Sư',
      product: {
        slug: 'pho-10-ly-quoc-su',
        name: 'Phở 10 Lý Quốc Sư',
        model: 'Phở 10',
        category_id: null,
        metadata: { category_slug: 'restaurants' },
        specifications: {},
      },
    };
    entries[2] = {
      name: 'Vietcombank',
      product: {
        slug: 'vietcombank',
        name: 'Vietcombank',
        model: 'Vietcombank',
        category_id: null,
        metadata: { category_slug: 'banks' },
        specifications: {},
      },
    };
    entries[3] = {
      name: 'FPT Fiber',
      product: {
        slug: 'fpt-fiber',
        name: 'FPT Fiber',
        model: 'FPT Fiber',
        category_id: null,
        metadata: { category_slug: 'internet-telecom' },
        specifications: {},
      },
    };

    const schema = buildVersusItemListSchema(
      'Phở 10 \uD800',
      'Vietcombank',
      entries,
      '/en/compare/pho-10-ly-quoc-su-vs-vietcombank'
    );
    assert.equal(
      schema['@id'],
      'https://rate.vn/compare/pho-10-ly-quoc-su-vs-vietcombank#itemlist'
    );
    assert.equal(schema.name, 'Phở 10 vs Vietcombank');
    assert.equal(schema.numberOfItems, 3);
    assert.deepEqual(
      schema.itemListElement.map((el) => ({
        position: el.position,
        name: el.name,
        url: el.url,
      })),
      [
        {
          position: 1,
          name: 'Phở 10 Lý Quốc Sư',
          url: 'https://rate.vn/restaurants/pho-10-ly-quoc-su',
        },
        {
          position: 2,
          name: 'Vietcombank',
          url: 'https://rate.vn/banks/vietcombank',
        },
        {
          position: 3,
          name: 'FPT Fiber',
          url: 'https://rate.vn/internet-telecom/fpt-fiber',
        },
      ]
    );
    for (const el of schema.itemListElement) {
      assert.equal(/\/(?:en|cs)\//.test(el.url), false);
    }
  });
});

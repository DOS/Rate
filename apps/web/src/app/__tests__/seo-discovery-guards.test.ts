import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { env } from '@/env.mjs';

function makeMasterProduct(
  slug: string,
  categorySlug: string,
  overrides: Partial<MasterProduct> = {}
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name: `Product ${slug}`,
    brand: 'TestBrand',
    model: slug,
    model_key: slug,
    category_id: null,
    metadata: { category_slug: categorySlug },
    specifications: {},
    key_specs: {},
    images: [],
    colors: [],
    min_price: 10_000_000,
    max_price: 12_000_000,
    merchant_count: 3,
    total_reviews: 25,
    average_rating: 4.6,
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    expert_rating: 8.8,
    authentic_review_count: 20,
    status: 'published',
    updated_at: '2026-11-15T00:00:00Z',
    ...overrides,
  } as MasterProduct;
}

async function main(): Promise<void> {
  const sitemapMod = await import('../sitemap');
  const robotsMod = await import('../robots');
  const llmsMod = await import('../llms.txt/route');

  // 1. Verify Next.js metadata / route export surfaces (no non-standard exports added)
  {
    const sitemapExports = Object.keys(sitemapMod).sort();
    assert.deepEqual(
      sitemapExports,
      [
        'SITEMAP_MAX_TOTAL_URLS',
        'SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY',
        'SITEMAP_MAX_VERSUS_URLS',
        'buildSitemapProductEntries',
        'buildSitemapVersusEntries',
        'capSitemapEntries',
        'default',
        'revalidate',
        'sanitizeSitemapImageUrl',
        'staticEntries',
      ],
      'sitemap.ts must preserve only its existing exports'
    );
    assert.equal(sitemapMod.revalidate, 3600);
    assert.equal(sitemapMod.SITEMAP_MAX_TOTAL_URLS, 50_000);
    assert.equal(sitemapMod.SITEMAP_MAX_VERSUS_URLS, 2_500);
    assert.equal(sitemapMod.SITEMAP_MAX_VERSUS_PAIRS_PER_CATEGORY, 25);

    const robotsExports = Object.keys(robotsMod).sort();
    assert.deepEqual(
      robotsExports,
      ['default'],
      'robots.ts must export only default'
    );

    const llmsExports = Object.keys(llmsMod).sort();
    assert.deepEqual(
      llmsExports,
      ['GET', 'OPTIONS', 'dynamic'],
      'llms.txt/route.ts must export only dynamic, GET, and OPTIONS'
    );
    assert.equal(llmsMod.dynamic, 'force-static');
  }

  // 2. sitemap.ts baseUrl validation and fallback
  {
    const baseRow = {
      slug: 'galaxy-s25-ultra',
      category_id: null,
      metadata: { category_slug: 'smartphones' },
      updated_at: '2026-11-15T00:00:00Z',
    };

    // Valid HTTPS with multiple trailing slashes
    const trailingSlashEntries = sitemapMod.buildSitemapProductEntries({
      products: [baseRow],
      baseUrl: 'https://rate.vn///',
    });
    assert.equal(trailingSlashEntries.length, 1);
    assert.equal(
      trailingSlashEntries[0]?.url,
      'https://rate.vn/smartphones/galaxy-s25-ultra'
    );

    // Valid HTTP origin for local/staging testing
    const httpEntries = sitemapMod.buildSitemapProductEntries({
      products: [baseRow],
      baseUrl: 'http://localhost:3000///',
    });
    assert.equal(
      httpEntries[0]?.url,
      'http://localhost:3000/smartphones/galaxy-s25-ultra'
    );

    // Malformed / credentialed / non-http(s) baseUrl values fall back to https://rate.vn
    for (const badBase of [
      '',
      '   ',
      'not-a-url',
      'javascript:alert(1)',
      'ftp://rate.vn',
      'https://user:pass@rate.vn',
      'https://rate.vn?foo=bar',
      'https://rate.vn#hash',
      'https://rate.vn/\n',
      42 as unknown as string,
      null as unknown as string,
    ]) {
      const entries = sitemapMod.buildSitemapProductEntries({
        products: [baseRow],
        baseUrl: badBase,
      });
      assert.equal(
        entries[0]?.url,
        'https://rate.vn/smartphones/galaxy-s25-ultra',
        `malformed baseUrl (${String(badBase)}) must fall back to https://rate.vn`
      );
    }

    // Versus entries also validate baseUrl safely
    const versusBadBase = sitemapMod.buildSitemapVersusEntries({
      products: [
        makeMasterProduct('alpha-phone', 'smartphones'),
        makeMasterProduct('beta-phone', 'smartphones'),
      ],
      categories: ['smartphones'],
      baseUrl: 'https://user:pass@evil.example///',
    });
    assert.equal(versusBadBase.length, 1);
    assert.equal(
      versusBadBase[0]?.url,
      'https://rate.vn/compare/alpha-phone-vs-beta-phone'
    );
  }

  // 3. sitemap.ts sparse array guards using deterministic createHoleWatch()
  {
    const holeWatch = createHoleWatch();

    const sparseProducts = new Array(1_000_000) as Array<{
      slug: string;
      category_id: string | null;
      metadata: Record<string, unknown> | null;
      updated_at: string | null;
    }>;
    sparseProducts[999_999] = {
      slug: 'sparse-phone',
      category_id: null,
      metadata: { category_slug: 'smartphones' },
      updated_at: '2026-11-16T00:00:00Z',
    };

    const sparseImages = new Array(1_000_000) as string[];
    sparseImages[999_999] = '/img/sparse-phone.png';

    const sparseCandidates = new Array(1_000_000) as MasterProduct[];
    sparseCandidates[999_999] = makeMasterProduct(
      'sparse-phone',
      'smartphones',
      {
        images: holeWatch.track(sparseImages),
      }
    );

    const sparseVariants = new Array(1_000_000) as string[];
    sparseVariants[999_999] = 'sparse-phone';

    const productEntries = sitemapMod.buildSitemapProductEntries({
      products: holeWatch.track(sparseProducts),
      candidateProducts: holeWatch.track(sparseCandidates),
      variantsByItemSlug: new Map([
        ['sparse-phone', holeWatch.track(sparseVariants)],
      ]),
      baseUrl: 'https://rate.vn/',
    });

    assert.equal(productEntries.length, 1);
    assert.equal(
      productEntries[0]?.url,
      'https://rate.vn/smartphones/sparse-phone'
    );
    assert.deepEqual(productEntries[0]?.images, [
      'https://rate.vn/img/sparse-phone.png',
    ]);
    assert.equal(
      productEntries[0]?.lastModified instanceof Date
        ? productEntries[0].lastModified.toISOString()
        : productEntries[0]?.lastModified,
      '2026-11-16T00:00:00.000Z'
    );

    const sparseVersusProducts = new Array(1_000_000) as MasterProduct[];
    sparseVersusProducts[999_998] = makeMasterProduct(
      'sparse-alpha',
      'smartphones'
    );
    sparseVersusProducts[999_999] = makeMasterProduct(
      'sparse-beta',
      'smartphones'
    );

    const sparseCategories = new Array(1_000_000) as Array<'smartphones'>;
    sparseCategories[999_999] = 'smartphones';

    const versusEntries = sitemapMod.buildSitemapVersusEntries({
      products: holeWatch.track(sparseVersusProducts),
      categories: holeWatch.track(sparseCategories),
      baseUrl: 'https://rate.vn',
    });
    assert.equal(versusEntries.length, 1);
    assert.equal(
      versusEntries[0]?.url,
      'https://rate.vn/compare/sparse-alpha-vs-sparse-beta'
    );

    const sparseCapInput = new Array(1_000_000) as Array<{ url: string }>;
    sparseCapInput[999_999] = { url: 'https://rate.vn/smartphones/sparse-cap' };
    const capped = sitemapMod.capSitemapEntries(
      holeWatch.track(sparseCapInput),
      10
    );
    assert.equal(capped.length, 1);
    assert.equal(capped[0]?.url, 'https://rate.vn/smartphones/sparse-cap');

    holeWatch.assertNoHoleScan();
  }

  // 4. sitemap.ts revoked Proxy, throwing getters, and prototype pollution safety
  {
    const { proxy: revokedObj, revoke: revokeObj } = Proxy.revocable({}, {});
    revokeObj();
    const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([], {});
    revokeArr();

    assert.deepEqual(
      sitemapMod.buildSitemapProductEntries(
        revokedObj as unknown as Parameters<
          typeof sitemapMod.buildSitemapProductEntries
        >[0]
      ),
      []
    );
    assert.deepEqual(
      sitemapMod.buildSitemapVersusEntries(
        revokedObj as unknown as Parameters<
          typeof sitemapMod.buildSitemapVersusEntries
        >[0]
      ),
      []
    );
    assert.deepEqual(
      sitemapMod.capSitemapEntries(revokedArr as unknown as []),
      []
    );

    const throwingVersusProduct = {
      slug: 'poison-phone',
      get metadata() {
        throw new Error('throwing metadata getter');
      },
    };
    const versusRes = sitemapMod.buildSitemapVersusEntries({
      products: [
        throwingVersusProduct as unknown as MasterProduct,
        makeMasterProduct('clean-alpha', 'smartphones'),
        makeMasterProduct('clean-beta', 'smartphones'),
      ],
      categories: ['smartphones'],
      itemSlugs: { get: () => 'evil-item' } as unknown as ReadonlyMap<
        string,
        string
      >,
      categorySlugById: { get: () => 'laptops' } as unknown as ReadonlyMap<
        string,
        string
      >,
    });
    assert.equal(versusRes.length, 1);
    assert.equal(
      versusRes[0]?.url,
      'https://rate.vn/compare/clean-alpha-vs-clean-beta'
    );

    // staticEntries handles malformed dates safely
    const staticFallback = sitemapMod.staticEntries(
      {
        byCategory: { get: () => new Date() },
        latest: 'bad',
      } as unknown as Parameters<typeof sitemapMod.staticEntries>[0],
      new Date('invalid')
    );
    assert.ok(staticFallback.length >= 16);
    assert.equal(staticFallback[0]?.url, 'https://rate.vn/');
    assert.equal(staticFallback[0]?.lastModified, undefined);
  }

  // 5. sitemap.ts image URL sanitization edge cases
  {
    assert.equal(
      sitemapMod.sanitizeSitemapImageUrl(
        '/img/devices/a.jpg',
        'https://rate.vn///'
      ),
      'https://rate.vn/img/devices/a.jpg'
    );
    assert.equal(
      sitemapMod.sanitizeSitemapImageUrl(
        '/img/devices/a.jpg',
        'https://user:pass@rate.vn'
      ),
      null
    );
    assert.equal(
      sitemapMod.sanitizeSitemapImageUrl(
        'https://rate.vn/img/a.jpg\u0000',
        'https://rate.vn'
      ),
      null
    );
    assert.equal(
      sitemapMod.sanitizeSitemapImageUrl(
        'https://rate.vn/img/a.jpg?a=1&b=2',
        'https://rate.vn'
      ),
      'https://rate.vn/img/a.jpg?a=1&amp;b=2'
    );
  }

  // 6. robots.ts policy and malformed env.APP_PUBLIC_URL guards
  {
    const prevVercelEnv = process.env.VERCEL_ENV;
    const prevPublicUrl = env.APP_PUBLIC_URL;
    try {
      // Production policy
      process.env.VERCEL_ENV = 'production';
      env.APP_PUBLIC_URL = 'https://rate.vn///';
      const prod = robotsMod.default();
      assert.ok(Array.isArray(prod.rules));
      const wildcardRule = prod.rules.find((r) => r.userAgent === '*');
      assert.ok(wildcardRule);
      for (const requiredAllow of [
        '/',
        '/mcp',
        '/llms.txt',
        '/.well-known/mcp.json',
        '/.well-known/mcp/server-card.json',
        '/api/v1/rate/openapi.json',
        '/api/v1/rate/og?',
      ]) {
        assert.ok(
          Array.isArray(wildcardRule.allow) &&
            wildcardRule.allow.includes(requiredAllow),
          `production robots must allow ${requiredAllow}`
        );
      }
      for (const requiredDisallow of ['/api/v1/rate/og$', '/api/mcp$']) {
        assert.ok(
          Array.isArray(wildcardRule.disallow) &&
            wildcardRule.disallow.includes(requiredDisallow),
          `production robots must disallow ${requiredDisallow}`
        );
      }
      assert.equal(prod.sitemap, 'https://rate.vn/sitemap.xml');

      // Subpath base URL
      env.APP_PUBLIC_URL = 'https://staging.rate.vn/app///';
      assert.equal(
        robotsMod.default().sitemap,
        'https://staging.rate.vn/app/sitemap.xml'
      );

      // Malformed / unsafe APP_PUBLIC_URL must never throw and must fall back
      for (const badUrl of [
        '',
        '   ',
        'not a url',
        'javascript:alert(1)',
        'https://user:pass@rate.vn',
        'https://rate.vn?q=1',
        'https://rate.vn#frag',
        null as unknown as string,
        123 as unknown as string,
      ]) {
        env.APP_PUBLIC_URL = badUrl;
        const result = robotsMod.default();
        assert.equal(
          result.sitemap,
          'https://rate.vn/sitemap.xml',
          `robots() must fall back cleanly for malformed APP_PUBLIC_URL (${String(badUrl)})`
        );
      }

      // Non-production policy
      delete process.env.VERCEL_ENV;
      const nonProd = robotsMod.default();
      assert.deepEqual(nonProd, {
        rules: {
          userAgent: '*',
          disallow: '/',
        },
      });
    } finally {
      if (prevVercelEnv === undefined) {
        delete process.env.VERCEL_ENV;
      } else {
        process.env.VERCEL_ENV = prevVercelEnv;
      }
      env.APP_PUBLIC_URL = prevPublicUrl;
    }
  }

  // 7. llms.txt/route.ts success headers and defensive 503 fallback
  {
    const okRes = await llmsMod.GET();
    assert.equal(okRes.status, 200);
    assert.equal(
      okRes.headers.get('content-type'),
      'text/plain; charset=utf-8'
    );
    assert.equal(
      okRes.headers.get('cache-control'),
      'public, s-maxage=3600, stale-while-revalidate=86400'
    );
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    const okBody = await okRes.text();
    assert.ok(okBody.length > 0 && okBody.includes('/api/mcp'));

    // Trigger an unexpected throw during header assembly to verify 503 fallback
    const origObjectKeys = Object.keys;
    let threwOnce = false;
    try {
      Object.keys = ((target: object) => {
        if (!threwOnce) {
          threwOnce = true;
          throw new Error('simulated header assembly failure');
        }
        return origObjectKeys(target);
      }) as typeof Object.keys;
      const errRes = await llmsMod.GET();
      assert.equal(threwOnce, true);
      assert.equal(errRes.status, 503);
      assert.equal(
        errRes.headers.get('content-type'),
        'text/plain; charset=utf-8'
      );
      assert.equal(errRes.headers.get('cache-control'), 'no-store');
      assert.equal(errRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(errRes.headers.get('x-robots-tag'), 'noindex');
      const errBody = await errRes.text();
      assert.equal(
        errBody.includes('simulated header assembly failure'),
        false
      );
    } finally {
      Object.keys = origObjectKeys;
    }
  }

  console.log('✅ SEO discovery guards suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

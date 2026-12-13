import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const TEN_SCALE_FORBIDDEN_RE =
  /(?:\/\s?10(?:\.0)?\b|\bout of 10\b|\b10[- ]point\b|\bthang (?:điểm )?10\b|\/\s*5\s+stars?\b)/i;

function postgrestWantedValues(filter: string | null): string[] | null {
  if (!filter) return null;
  if (filter.startsWith('eq.')) return [filter.slice(3)];
  if (filter.startsWith('in.(') && filter.endsWith(')')) {
    return filter
      .slice(4, -1)
      .split(',')
      .map((s) => s.replace(/^"|"$/g, ''));
  }
  return null;
}

async function main(): Promise<void> {
  const opensearchRoute = await import('../opensearch.xml/route');
  // 1. Export surface stays strictly Next.js route exports only
  assert.deepEqual(
    Object.keys(opensearchRoute).sort(),
    ['GET', 'OPTIONS', 'dynamic'],
    'opensearch.xml/route.ts must export only dynamic, GET, and OPTIONS'
  );
  assert.equal(opensearchRoute.dynamic, 'force-static');

  // 2. GET() returns 200 with OpenSearch XML headers, CORS headers, and valid XML
  const getRes = await opensearchRoute.GET();
  assert.equal(getRes.status, 200);
  assert.equal(
    getRes.headers.get('content-type'),
    'application/opensearchdescription+xml; charset=utf-8'
  );
  assert.equal(
    getRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(getRes.headers.get('access-control-allow-origin'), '*');
  assert.ok(
    getRes.headers.get('access-control-allow-methods')?.includes('GET'),
    'GET response must include Access-Control-Allow-Methods'
  );

  const xml = await getRes.text();
  assert.ok(
    xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'),
    'XML must start with UTF-8 XML declaration'
  );
  assert.ok(xml.endsWith('\n'), 'XML must end with a trailing newline');
  assert.equal(
    /[\u2013\u2014]/.test(xml),
    false,
    'XML must contain zero em-dashes or en-dashes'
  );

  const xmlnsMatch = /<OpenSearchDescription\s+xmlns="([^"]+)"/.exec(xml);
  assert.ok(xmlnsMatch, 'XML must declare OpenSearchDescription xmlns');
  const xmlnsUrl = new URL(xmlnsMatch[1]!);
  assert.equal(xmlnsUrl.hostname, 'a9.com');
  assert.equal(xmlnsUrl.pathname, '/-/spec/opensearch/1.1/');

  const shortNameMatch = /<ShortName>([^<]+)<\/ShortName>/.exec(xml);
  assert.equal(shortNameMatch?.[1], 'Rate.vn');

  const descriptionMatch = /<Description>([^<]+)<\/Description>/.exec(xml);
  assert.equal(
    descriptionMatch?.[1],
    'Search verified product reviews, prices, and ratings on Rate.vn'
  );

  assert.match(xml, /<InputEncoding>UTF-8<\/InputEncoding>/);
  assert.match(xml, /<OutputEncoding>UTF-8<\/OutputEncoding>/);

  const imageMatch =
    /<Image\s+width="16"\s+height="16"\s+type="image\/x-icon">([^<]+)<\/Image>/.exec(
      xml
    );
  assert.ok(imageMatch, 'XML must include 16x16 favicon Image element');
  const imageUrl = new URL(imageMatch[1]!);
  assert.equal(imageUrl.protocol, 'https:');
  assert.equal(imageUrl.hostname, 'rate.vn');
  assert.equal(imageUrl.pathname, '/favicon.ico');

  const urlTemplates = Array.from(
    xml.matchAll(/<Url\b[^>]*\btemplate="([^"]+)"[^>]*\/>/g)
  ).map((match) => ({
    tag: match[0],
    template: match[1]!,
  }));
  assert.equal(
    urlTemplates.length,
    3,
    'XML must define exactly three <Url> elements (search, suggestions, and self)'
  );
  assert.equal(
    /&(?!amp;|lt;|gt;|quot;|apos;)/.test(xml),
    false,
    'XML must properly escape all ampersands'
  );

  const searchUrlEntry = urlTemplates.find((entry) =>
    /type="text\/html"/.test(entry.tag)
  );
  assert.ok(searchUrlEntry, 'XML must include text/html search <Url>');
  assert.match(searchUrlEntry.tag, /\bmethod="get"/);
  const parsedSearchUrl = new URL(
    searchUrlEntry.template.replace('{searchTerms}', 'iphone')
  );
  assert.equal(parsedSearchUrl.protocol, 'https:');
  assert.equal(parsedSearchUrl.hostname, 'rate.vn');
  assert.equal(parsedSearchUrl.pathname, '/inspect');
  assert.equal(parsedSearchUrl.searchParams.get('q'), 'iphone');
  assert.equal(
    searchUrlEntry.template.endsWith('/inspect?q={searchTerms}'),
    true
  );

  const suggestionsUrlEntry = urlTemplates.find((entry) =>
    /type="application\/x-suggestions\+json"/.test(entry.tag)
  );
  assert.ok(
    suggestionsUrlEntry,
    'XML must include application/x-suggestions+json <Url>'
  );
  assert.match(suggestionsUrlEntry.tag, /\bmethod="get"/);
  assert.ok(
    suggestionsUrlEntry.template.includes('&amp;format=opensearch'),
    'Suggestions template must XML-escape & as &amp;'
  );
  const parsedSuggestionsUrl = new URL(
    suggestionsUrlEntry.template
      .replace(/&amp;/g, '&')
      .replace('{searchTerms}', 'iphone')
  );
  assert.equal(parsedSuggestionsUrl.protocol, 'https:');
  assert.equal(parsedSuggestionsUrl.hostname, 'rate.vn');
  assert.equal(parsedSuggestionsUrl.pathname, '/api/v1/rate/lookup');
  assert.equal(parsedSuggestionsUrl.searchParams.get('q'), 'iphone');
  assert.equal(parsedSuggestionsUrl.searchParams.get('format'), 'opensearch');

  const selfUrlEntry = urlTemplates.find((entry) =>
    /type="application\/opensearchdescription\+xml"/.test(entry.tag)
  );
  assert.ok(selfUrlEntry, 'XML must include self-referencing <Url>');
  assert.match(selfUrlEntry.tag, /\brel="self"/);
  const parsedSelfUrl = new URL(selfUrlEntry.template);
  assert.equal(parsedSelfUrl.protocol, 'https:');
  assert.equal(parsedSelfUrl.hostname, 'rate.vn');
  assert.equal(parsedSelfUrl.pathname, '/opensearch.xml');

  // 3. OPTIONS() returns 204 with CORS headers and X-Content-Type-Options: nosniff
  const optionsRes = await opensearchRoute.OPTIONS();
  assert.equal(optionsRes.status, 204);
  assert.equal(optionsRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(optionsRes.headers.get('access-control-allow-origin'), '*');
  assert.ok(
    optionsRes.headers.get('access-control-allow-methods')?.includes('OPTIONS'),
    'OPTIONS response must include Access-Control-Allow-Methods'
  );

  // 4. [locale]/layout.tsx includes the OpenSearch discovery <link> in <head>
  const layoutPath = path.join(__dirname, '../[locale]/layout.tsx');
  const layoutSrc = fs.readFileSync(layoutPath, 'utf8');
  const headMatch = /<head>([\s\S]*?)<\/head>/.exec(layoutSrc);
  assert.ok(headMatch, '[locale]/layout.tsx must contain a <head> block');
  const headHtml = headMatch[1]!;
  const linkTags = Array.from(headHtml.matchAll(/<link\b[\s\S]*?\/>/g)).map(
    (m) => m[0]
  );
  const openSearchLink = linkTags.find(
    (tag) =>
      /\brel="search"/.test(tag) &&
      /\btype="application\/opensearchdescription\+xml"/.test(tag) &&
      /\bhref="\/opensearch\.xml"/.test(tag) &&
      /\btitle="Rate\.vn"/.test(tag)
  );
  assert.ok(
    openSearchLink,
    '[locale]/layout.tsx <head> must include <link rel="search" type="application/opensearchdescription+xml" href="/opensearch.xml" title="Rate.vn" />'
  );

  // 5. /api/v1/rate/lookup?q=...&format=opensearch returns OpenSearch Suggestions 1.1 JSON tuple
  const prevFetch = globalThis.fetch;
  const PHONE_CATEGORY_ID = 'aaaaaaaa-1111-4111-8111-111111113803';
  const stubProducts = [
    {
      id: '11111111-1111-4111-8111-111111113803',
      slug: 'apple-iphone-16-pro-max-256gb',
      name: 'Apple iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      category_id: PHONE_CATEGORY_ID,
      rating_score: 4.76,
      user_rating_weighted: 4.76,
      average_rating: 4.8,
      total_reviews: 215,
      authentic_review_count: 198,
      expert_rating: 9.2,
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
      is_published: true,
    },
    {
      id: '22222222-2222-4222-8222-222222223803',
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16',
      category_id: PHONE_CATEGORY_ID,
      rating_score: null,
      user_rating_weighted: null,
      average_rating: 0,
      total_reviews: 0,
      authentic_review_count: 0,
      expert_rating: 8.4,
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
      is_published: true,
    },
  ];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const parsed = new URL(urlStr);
    if (parsed.origin !== 'https://stub.supabase.test') {
      return prevFetch(input, init);
    }
    const jsonRes = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'content-range': '0-0/*',
        },
      });
    if (parsed.pathname.endsWith('/rest/v1/categories')) {
      return jsonRes([
        { id: PHONE_CATEGORY_ID, slug: 'smartphones', name: 'Smartphones' },
      ]);
    }
    if (parsed.pathname.endsWith('/rest/v1/rpc/search_master_products')) {
      let parsedBody: { p_offset?: number } = {};
      if (typeof init?.body === 'string') {
        try {
          parsedBody = JSON.parse(init.body) as { p_offset?: number };
        } catch {
          parsedBody = {};
        }
      }
      return jsonRes(Number(parsedBody.p_offset ?? 0) > 0 ? [] : stubProducts);
    }
    if (parsed.pathname.endsWith('/rest/v1/master_products')) {
      const slugFilter = postgrestWantedValues(parsed.searchParams.get('slug'));
      if (slugFilter) {
        return jsonRes(
          stubProducts.filter((p) => slugFilter.includes(String(p.slug ?? '')))
        );
      }
      const idFilter = postgrestWantedValues(parsed.searchParams.get('id'));
      if (idFilter) {
        return jsonRes(
          stubProducts.filter((p) => idFilter.includes(String(p.id ?? '')))
        );
      }
      return jsonRes(stubProducts);
    }
    return jsonRes([]);
  }) as typeof fetch;

  try {
    const lookupRoute = await import('../api/v1/rate/lookup/route');
    // 5a. Empty query with format=opensearch returns valid empty OpenSearch tuple
    const emptyOsRes = await lookupRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/lookup?format=opensearch', {
        headers: { 'x-forwarded-for': '198.51.100.38' },
      })
    );
    assert.equal(emptyOsRes.status, 200);
    assert.equal(
      emptyOsRes.headers.get('content-type'),
      'application/x-suggestions+json; charset=utf-8'
    );
    assert.equal(emptyOsRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      emptyOsRes.headers.get('cache-control'),
      'public, s-maxage=30, stale-while-revalidate=120'
    );
    assert.deepEqual(await emptyOsRes.json(), ['', [], [], []]);

    // 5b. Empty query without format=opensearch still returns 400 JSON error
    const emptyJsonRes = await lookupRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/lookup', {
        headers: { 'x-forwarded-for': '198.51.100.39' },
      })
    );
    assert.equal(emptyJsonRes.status, 400);

    // 5c. Non-empty query with format=opensearch returns OpenSearch 4-tuple with 5-star ratings only and BiDi stripping
    const osRes = await lookupRoute.GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/lookup?q=iphone%E2%80%AE&format=opensearch&locale=en',
        { headers: { 'x-forwarded-for': '198.51.100.40' } }
      )
    );
    assert.equal(osRes.status, 200);
    assert.equal(
      osRes.headers.get('content-type'),
      'application/x-suggestions+json; charset=utf-8'
    );
    assert.equal(osRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(osRes.headers.get('access-control-allow-origin'), '*');
    const osRaw = await osRes.text();
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(osRaw), false);
    assert.equal(/[\u2013\u2014]/.test(osRaw), false);
    assert.equal(
      /\u202E/.test(osRaw),
      false,
      'BiDi override chars must be stripped'
    );

    const tuple = JSON.parse(osRaw) as [string, string[], string[], string[]];
    assert.equal(Array.isArray(tuple), true);
    assert.equal(tuple.length, 4);
    assert.equal(tuple[0], 'iphone');
    assert.equal(tuple[1].length, tuple[2].length);
    assert.equal(tuple[1].length, tuple[3].length);
    assert.ok(
      tuple[1].length >= 2,
      'Expected at least 2 OpenSearch suggestions'
    );
    assert.equal(
      new Set(tuple[3]).size,
      tuple[3].length,
      'URLs must be deduplicated'
    );
    assert.ok(
      tuple[3].every((u) => u.startsWith('https://rate.vn/')),
      'All OpenSearch suggestion URLs must use https://rate.vn/'
    );
    assert.ok(
      tuple[2].some((d) => d.includes('★ 4.8/5 (198)')),
      'Buyer rating must use 5-star display format with authentic_review_count'
    );
    assert.ok(
      tuple[2].some((d) => d.includes('Expert ★ 4.2/5')),
      'Expert rating from MasterProduct.expert_rating must be normalized to 5-star display format'
    );

    // 5c-bis. Repeated spaces in submitted query are preserved in tuple[0] for Firefox correlation
    const spacedRes = await lookupRoute.GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/lookup?q=iphone%20%2016&format=opensearch&locale=en',
        { headers: { 'x-forwarded-for': '198.51.100.45' } }
      )
    );
    assert.equal(spacedRes.status, 200);
    const spacedTuple = (await spacedRes.json()) as [
      string,
      string[],
      string[],
      string[],
    ];
    assert.equal(
      spacedTuple[0],
      'iphone  16',
      'OpenSearch tuple[0] must preserve repeated internal spaces from submitted query'
    );

    // 5d. Standard JSON lookup remains backwards-compatible
    const jsonRes = await lookupRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/lookup?q=iphone', {
        headers: { 'x-forwarded-for': '198.51.100.41' },
      })
    );
    assert.equal(jsonRes.status, 200);
    const jsonBody = (await jsonRes.json()) as {
      ok?: boolean;
      data?: Record<string, unknown>;
    };
    assert.equal(jsonBody.ok, true);
    assert.ok(jsonBody.data && typeof jsonBody.data === 'object');

    // 5e. Merchant shop URL lookup with format=opensearch includes MerchantSummary.rating_star
    const prevMerchantFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const parsed = new URL(urlStr);
      if (
        parsed.origin === 'https://stub.supabase.test' &&
        parsed.pathname.endsWith('/rest/v1/merchants')
      ) {
        return new Response(
          JSON.stringify([
            {
              id: 'merchant-cellphones-official',
              name: 'CellphoneS Official',
              platform: 'shopee',
              platform_shop_id: '123456',
              rating_star: 4.86,
              shop_url: 'https://shopee.vn/shop/123456',
            },
          ]),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'content-range': '0-0/*',
            },
          }
        );
      }
      return prevMerchantFetch(input, init);
    }) as typeof fetch;
    try {
      const merchantOsRes = await lookupRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/lookup?q=https%3A%2F%2Fshopee.vn%2Fshop%2F123456&format=opensearch&locale=en',
          { headers: { 'x-forwarded-for': '198.51.100.42' } }
        )
      );
      assert.equal(merchantOsRes.status, 200);
      const merchantTuple = (await merchantOsRes.json()) as [
        string,
        string[],
        string[],
        string[],
      ];
      assert.equal(merchantTuple.length, 4);
      const mIdx = merchantTuple[3].findIndex((u) =>
        u.endsWith('/merchants/merchant-cellphones-official')
      );
      assert.ok(
        mIdx >= 0,
        'Expected merchant canonical URL in OpenSearch tuple'
      );
      assert.ok(
        merchantTuple[2][mIdx]?.includes('★ 4.9/5'),
        'Merchant OpenSearch description must include 5-star rating_star'
      );
    } finally {
      globalThis.fetch = prevMerchantFetch;
    }
  } finally {
    globalThis.fetch = prevFetch;
  }

  console.log('✅ opensearch-xml suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

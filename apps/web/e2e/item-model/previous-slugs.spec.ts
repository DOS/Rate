import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
} from '@playwright/test';

// metadata.previous_slugs redirects (DOS/Rate#2402, behaviour from #2279 and #2291), on the
// fixtures at the end of seed.sql in this folder:
//   e2e:item-merge         survivor of a merge, answers for four old slugs
//   e2e-item-merge-old     a plain rename of its slug
//   e2e-item-merge-dup     the slug of a duplicate Item the merge archived
//   e2e-item-phone(-128gb) the LIVE slugs of another Item, also listed in previous_slugs
//   e2e-item-phone-old     a plain rename of `e2e:item-phone` (seed.sql, #2279)
const SURVIVOR = '/smartphones/e2e-item-merge';
const SURVIVOR_CANONICAL = 'https://rate.vn/smartphones/e2e-item-merge';
const LOCALES = ['vi', 'en'] as const;

/**
 * The redirect's target as `pathname + search`. `next start` sends the Location
 * header twice (Vercel sends it once), so every copy must name the same target.
 */
function targetOf(res: APIResponse, baseURL: string | undefined): string {
  expect(res.status(), res.url()).toBe(308);
  const targets = new Set(
    res
      .headersArray()
      .filter(({ name }) => name.toLowerCase() === 'location')
      .map(({ value }) => {
        const url = new URL(value, baseURL);
        return `${url.pathname}${url.search}`;
      })
  );
  expect(targets.size, res.url()).toBe(1);
  return [...targets][0]!;
}

/** One request without following redirects, with the visitor's locale cookie. */
function hop(
  request: APIRequestContext,
  path: string,
  locale: (typeof LOCALES)[number] = 'vi'
) {
  return request.get(path, {
    maxRedirects: 0,
    headers: { cookie: `NEXT_LOCALE=${locale}` },
  });
}

const canonicalOf = async (request: APIRequestContext, path: string) => {
  const res = await request.get(path);
  expect(res.status(), path).toBe(200);
  return (await res.text()).match(/<link rel="canonical" href="([^"]+)"/)?.[1];
};

test('a renamed Item slug 308s to the current Item URL, in vi and en', async ({
  request,
  baseURL,
}) => {
  for (const locale of LOCALES) {
    expect(
      targetOf(
        await hop(request, '/smartphones/e2e-item-phone-old', locale),
        baseURL
      ),
      locale
    ).toBe('/smartphones/e2e-item-phone');
    expect(
      targetOf(
        await hop(request, '/smartphones/e2e-item-merge-old', locale),
        baseURL
      ),
      locale
    ).toBe(SURVIVOR);
  }
});

test('the redirect lands on a page that renders, whose canonical is the current URL', async ({
  request,
}) => {
  expect(await canonicalOf(request, SURVIVOR)).toBe(SURVIVOR_CANONICAL);
});

test('an old slug under another category path goes to the Item own category', async ({
  request,
  baseURL,
}) => {
  expect(
    targetOf(await hop(request, '/tablets/e2e-item-merge-old'), baseURL)
  ).toBe(SURVIVOR);
});

test('a merged-away Item slug resolves to the published survivor, not the archived Item', async ({
  request,
  baseURL,
}) => {
  // The archived duplicate keeps its row and its slug; its slug is never served.
  for (const locale of LOCALES) {
    expect(
      targetOf(
        await hop(request, '/smartphones/e2e-item-merge-dup', locale),
        baseURL
      ),
      locale
    ).toBe(SURVIVOR);
  }
  // Only the Item slug is listed on the survivor: the archived variant's own
  // slug is nobody's, so it stays a 404 rather than showing the archived Item.
  expect(
    (await hop(request, '/smartphones/e2e-item-merge-dup-64gb')).status()
  ).toBe(404);
});

test('a live Item or variant slug wins over previous_slugs', async ({
  request,
  baseURL,
}) => {
  // Both slugs are also listed on e2e:item-merge; neither moves.
  expect((await hop(request, '/smartphones/e2e-item-phone')).status()).toBe(
    200
  );
  expect(
    targetOf(await hop(request, '/smartphones/e2e-item-phone-128gb'), baseURL)
  ).toBe('/smartphones/e2e-item-phone?v=128gb');
});

test('an old variant slug keeps its size, an old Item slug lands on the bare Item URL', async ({
  request,
  baseURL,
}) => {
  expect(
    targetOf(await hop(request, '/smartphones/e2e-item-merge-64gb'), baseURL)
  ).toBe(`${SURVIVOR}?v=64gb`);
  expect(
    targetOf(await hop(request, '/smartphones/e2e-item-merge-128gb'), baseURL)
  ).toBe(`${SURVIVOR}?v=128gb`);
  // The Item route never reads the query string: whatever the visitor appended,
  // an old Item slug lands on the Item URL itself.
  const withQuery = await hop(
    request,
    '/smartphones/e2e-item-merge-old?v=128gb&utm_source=e2e'
  );
  expect(new URL(targetOf(withQuery, baseURL), 'http://x').pathname).toBe(
    SURVIVOR
  );
});

test('a locale-prefixed old URL keeps its query on the first hop and ends on the Item URL', async ({
  request,
  page,
  baseURL,
}) => {
  for (const locale of LOCALES) {
    // First hop: the prefix is stripped, the query kept, the locale stored.
    const first = await request.get(
      `/${locale}/smartphones/e2e-item-merge-old?utm_source=e2e`,
      { maxRedirects: 0 }
    );
    expect(targetOf(first, baseURL), locale).toBe(
      '/smartphones/e2e-item-merge-old?utm_source=e2e'
    );
    expect(first.headers()['set-cookie'], locale).toContain(
      `NEXT_LOCALE=${locale}`
    );
    // Followed to the end: one more 308 to the Item URL, which renders.
    await page.context().clearCookies();
    const res = await page.goto(
      `/${locale}/smartphones/e2e-item-merge-old?utm_source=e2e`
    );
    expect(res?.status(), locale).toBe(200);
    expect(new URL(page.url()).pathname, locale).toBe(SURVIVOR);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      'href',
      SURVIVOR_CANONICAL
    );
  }
});

test('a versus pair with an old slug 308s to the pair of current slugs', async ({
  request,
  baseURL,
}) => {
  expect(
    targetOf(
      await hop(request, '/compare/e2e-item-merge-old-vs-e2e-item-phone'),
      baseURL
    )
  ).toBe('/compare/e2e-item-merge-vs-e2e-item-phone');
});

test('an unknown slug stays a 404, with or without a locale or query', async ({
  request,
}) => {
  for (const locale of LOCALES) {
    expect(
      (
        await hop(request, '/smartphones/e2e-item-never-existed', locale)
      ).status(),
      locale
    ).toBe(404);
  }
  expect(
    (await hop(request, '/smartphones/e2e-item-never-existed?v=128gb')).status()
  ).toBe(404);
});

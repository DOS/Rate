import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  SHARE_IMAGE,
  SITE_URL,
  absoluteUrl,
  buildBreadcrumbListNode,
  buildMerchantDetailJsonLd,
  buildOgTruthCardImage,
  buildOgTruthCardPath,
  buildProductNotesItemList,
  buildSummaryItemListNode,
  buildVerifiedReviewJsonLdNodes,
  cleanJsonLdText,
  defaultTwitterCard,
  fitNamesTitle,
  fitTitle,
  isOgComboMaxStores,
  isOgComboMinTrust,
  isOgComboShippingPreset,
  productJsonLdImagesOrCard,
  resolveEntityMetadataTitles,
  safeExternalHttpUrl,
  sanitizeJsonLdOffers,
  sanitizeProductNotesItemList,
  sanitizeVerifiedReviewJsonLdNodes,
  shortenName,
  siteJsonLd,
  staticPageJsonLd,
} from '../seo';
import {
  buildSitemapLastModified,
  newestOf,
  rowLastModified,
  versusLastModified,
  type SitemapDatedRow,
  type SitemapLastModified,
} from '../sitemap-lastmod';
import {
  formatCitationMonthYear,
  formatCitationRawScore,
  isExpertCitationsMissingSchemaError,
  normalizeExpertCitationRows,
  sanitizeCitationUrl,
  toApiExpertCitation,
  type ExpertCitationItem,
} from '../expert-citations';
import {
  collapseWhitespace,
  formatDate,
  formatDecimal,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainNumber,
  formatPriceVnd,
  localizeDecimalPoints,
  localizeMeasuredDecimals,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '../locale-format';
import {
  getSpecUiDictionary,
  localizeSpecValue,
  localizeStoredVndAmounts,
  localizedSpecValue,
  normalizeStorageExpansion,
  specGroupHeading,
  specSectionBadge,
  untranslatedViWords,
} from '../spec-localizer';
import {
  buildProductSpecGroups,
  compareRowIsShown,
  isEmptySpecValue,
  known5g,
  localizeSpecParts,
} from '../product-spec-rows';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const SPARSE_INDEX = 10_000_000;
const SPARSE_INDEX_KEY = String(SPARSE_INDEX);
const NUMERIC_KEY_RE = /^(?:0|[1-9]\d*)$/;

function makeRevokedObjectProxy(): Record<string, unknown> {
  const { proxy, revoke } = Proxy.revocable<Record<string, unknown>>({}, {});
  revoke();
  return proxy;
}

function makeRevokedArrayProxy(): unknown[] {
  const { proxy, revoke } = Proxy.revocable<unknown[]>([], {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(
  keys: readonly string[]
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`hostile getter for ${key}`);
      },
    });
  }
  return obj;
}

function makeSparseHoleWatchArray<T>(item: T): {
  proxy: T[];
  holeProbes: string[];
} {
  const target: T[] = [];
  target[SPARSE_INDEX] = item;
  const holeProbes: string[] = [];

  const recordIfHole = (prop: PropertyKey) => {
    if (
      typeof prop === 'string' &&
      NUMERIC_KEY_RE.test(prop) &&
      prop !== SPARSE_INDEX_KEY
    ) {
      holeProbes.push(prop);
    }
  };

  const proxy = new Proxy(target, {
    get(t, prop, receiver) {
      recordIfHole(prop);
      return Reflect.get(t, prop, receiver);
    },
    has(t, prop) {
      recordIfHole(prop);
      return Reflect.has(t, prop);
    },
    getOwnPropertyDescriptor(t, prop) {
      recordIfHole(prop);
      return Reflect.getOwnPropertyDescriptor(t, prop);
    },
  });

  return { proxy, holeProbes };
}

function makeValidCitationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cit-1',
    status: 'published',
    source_url: 'https://www.gsmarena.com/apple-iphone-16-review.php',
    raw_score: 4.5,
    raw_scale_max: 5,
    normalized_score_5: 4.5,
    tested_variant_note: '256GB global',
    published_at: '2026-08-15T00:00:00Z',
    expert_sources: {
      id: 'src-1',
      slug: 'gsmarena',
      name: 'GSMArena',
      domain: 'gsmarena.com',
      source_kind: 'editorial_publication',
      is_active: true,
    },
    ...overrides,
  };
}

describe('sitemap-lastmod guards', () => {
  it('iterates sparse arrays without probing holes via Proxy hole-watch', () => {
    const row: SitemapDatedRow = {
      slug: 'iphone-16-pro',
      categorySlug: 'smartphones',
      updatedAt: '2026-10-10T00:00:00Z',
    };
    const { proxy: sparseRows, holeProbes: rowProbes } =
      makeSparseHoleWatchArray(row);
    const built = buildSitemapLastModified(sparseRows);
    assert.deepEqual(rowProbes, []);
    assert.equal(
      built.bySlug.get('iphone-16-pro')?.toISOString(),
      '2026-10-10T00:00:00.000Z'
    );

    const { proxy: sparseFallbacks, holeProbes: fbProbes } =
      makeSparseHoleWatchArray('iphone-16-pro-256gb');
    const builtWithFallback = buildSitemapLastModified([
      {
        slug: 'iphone-16-pro',
        categorySlug: 'smartphones',
        updatedAt: '2026-10-11T00:00:00Z',
        fallbackSlugs: sparseFallbacks,
      },
    ]);
    assert.deepEqual(fbProbes, []);
    assert.equal(
      versusLastModified(
        builtWithFallback,
        'iphone-16-pro-256gb',
        'missing'
      )?.toISOString(),
      '2026-10-11T00:00:00.000Z'
    );

    const { proxy: sparseCandidates, holeProbes: candProbes } =
      makeSparseHoleWatchArray('iphone-16-pro-256gb');
    assert.equal(
      versusLastModified(
        builtWithFallback,
        sparseCandidates,
        'missing'
      )?.toISOString(),
      '2026-10-11T00:00:00.000Z'
    );
    assert.deepEqual(candProbes, []);
  });

  it('survives revoked Proxies, throwing getters, hostile Maps, and hostile Dates', () => {
    const revokedObj = makeRevokedObjectProxy();
    const revokedArr = makeRevokedArrayProxy();

    const fromRevokedArr = buildSitemapLastModified(
      revokedArr as unknown as SitemapDatedRow[]
    );
    assert.equal(fromRevokedArr.latest, undefined);
    assert.equal(fromRevokedArr.bySlug.size, 0);

    const throwingRow = makeThrowingGetterObject([
      'slug',
      'categorySlug',
      'updatedAt',
      'fallbackSlugs',
    ]);
    const fromHostileRows = buildSitemapLastModified([
      revokedObj as unknown as SitemapDatedRow,
      throwingRow as unknown as SitemapDatedRow,
      {
        slug: 'clean-phone',
        categorySlug: 'smartphones',
        updatedAt: '2026-10-12T00:00:00Z',
      },
    ]);
    assert.equal(fromHostileRows.bySlug.size, 1);
    assert.equal(fromHostileRows.bySlug.has('clean-phone'), true);

    assert.equal(
      versusLastModified(
        revokedObj as unknown as SitemapLastModified,
        'clean-phone',
        'other'
      ),
      undefined
    );
    assert.equal(
      versusLastModified(
        makeThrowingGetterObject(['bySlug']) as unknown as SitemapLastModified,
        'clean-phone',
        'other'
      ),
      undefined
    );

    const hostileMap = new Proxy(new Map<string, Date>(), {
      get(_target, prop) {
        if (prop === 'get' || prop === 'entries' || prop === 'size') {
          throw new Error('hostile map trap');
        }
        return undefined;
      },
    });
    assert.equal(
      versusLastModified(
        {
          latest: undefined,
          byCategory: new Map(),
          bySlug: hostileMap,
        },
        'clean-phone',
        'other'
      ),
      undefined
    );

    const hostileDate = new Proxy(new Date('2026-10-12T00:00:00Z'), {
      get(_target, prop) {
        if (prop === 'getTime') {
          return () => {
            throw new Error('hostile date');
          };
        }
        return undefined;
      },
    });
    const validDate = new Date('2026-10-12T00:00:00Z');
    assert.equal(
      newestOf(
        revokedObj as unknown as Date,
        hostileDate,
        validDate
      )?.toISOString(),
      '2026-10-12T00:00:00.000Z'
    );
  });

  it('rejects lone UTF-16 surrogates in slugs and timestamps', () => {
    assert.equal(rowLastModified('2026-10-10T00:00:00Z\uD800'), undefined);
    const built = buildSitemapLastModified([
      {
        slug: 'phone-\uD800-bad',
        categorySlug: 'smartphones',
        updatedAt: '2026-10-10T00:00:00Z',
      },
      {
        slug: 'phone-ok',
        categorySlug: 'smartphones\uDC00',
        updatedAt: '2026-10-10T00:00:00Z',
      },
    ]);
    assert.equal(built.bySlug.size, 0);
  });
});

describe('seo guards', () => {
  it('handles sparse arrays without probing holes across list helpers', () => {
    const { proxy: sparseTitles, holeProbes: titleProbes } =
      makeSparseHoleWatchArray('Apple iPhone 16 Pro | Rate.vn');
    assert.equal(fitTitle(sparseTitles), 'Apple iPhone 16 Pro | Rate.vn');
    assert.deepEqual(titleProbes, []);

    const { proxy: sparseNames, holeProbes: namesProbes } =
      makeSparseHoleWatchArray('iPhone 16 Pro');
    assert.equal(fitNamesTitle(sparseNames), 'iPhone 16 Pro');
    assert.deepEqual(namesProbes, []);

    const { proxy: sparseNotes, holeProbes: notesProbes } =
      makeSparseHoleWatchArray('Long battery life');
    const notesList = buildProductNotesItemList(sparseNotes);
    assert.equal(notesList?.itemListElement.length, 1);
    assert.deepEqual(notesProbes, []);

    const { proxy: sparseImages, holeProbes: imgProbes } =
      makeSparseHoleWatchArray('https://rate.vn/img/a.png');
    assert.deepEqual(productJsonLdImagesOrCard(sparseImages, SHARE_IMAGE.url), [
      'https://rate.vn/img/a.png',
    ]);
    assert.deepEqual(imgProbes, []);

    const { proxy: sparseCrumbs, holeProbes: crumbProbes } =
      makeSparseHoleWatchArray({ name: 'Home', item: SITE_URL });
    const crumbs = buildBreadcrumbListNode(sparseCrumbs);
    assert.equal(crumbs?.itemListElement.length, 1);
    assert.deepEqual(crumbProbes, []);

    const { proxy: sparseFaq, holeProbes: faqProbes } =
      makeSparseHoleWatchArray({
        question: 'What is Rate.vn?',
        answer: 'Independent price and review verification.',
      });
    const faqDoc = staticPageJsonLd({
      type: 'FAQPage',
      path: '/faq',
      name: 'FAQ',
      description: 'Questions',
      locale: 'en',
      faq: sparseFaq,
    });
    assert.equal(faqDoc['@type'], 'FAQPage');
    assert.deepEqual(faqProbes, []);

    const { proxy: sparseSummary, holeProbes: summaryProbes } =
      makeSparseHoleWatchArray({
        name: 'Smartphones',
        url: `${SITE_URL}/smartphones`,
      });
    const summary = buildSummaryItemListNode({
      name: 'Top',
      items: sparseSummary,
    });
    assert.equal(summary.numberOfItems, 1);
    assert.deepEqual(summaryProbes, []);
  });

  it('clones and sanitizes defaultTwitterCard image objects safely', () => {
    const hostileImage = makeThrowingGetterObject([
      'url',
      'width',
      'height',
      'alt',
      'type',
    ]);
    const fallbackCard = defaultTwitterCard(
      hostileImage as unknown as { url: string }
    );
    assert.equal(fallbackCard.images[0], SHARE_IMAGE);

    const revokedCard = defaultTwitterCard(
      makeRevokedObjectProxy() as unknown as { url: string }
    );
    assert.equal(revokedCard.images[0], SHARE_IMAGE);

    const pollutedImage = Object.assign(Object.create({ alt: 'inherited' }), {
      url: 'https://rate.vn/img/card\uD800.png',
      width: -0,
      height: Number.POSITIVE_INFINITY,
      alt: 'Card \uDC00 Title',
    });
    const cleanCard = defaultTwitterCard(pollutedImage);
    const cardImg = cleanCard.images[0] as Record<string, unknown>;
    assert.equal(cardImg.url, 'https://rate.vn/img/card.png');
    assert.equal(cardImg.alt, 'Card  Title');
    assert.equal('width' in cardImg, false);
    assert.equal('height' in cardImg, false);
  });

  it('survives revoked Proxies, throwing getters, non-finite numbers, and lone surrogates', () => {
    const revokedObj = makeRevokedObjectProxy();
    const revokedArr = makeRevokedArrayProxy();

    assert.equal(fitTitle(revokedArr as unknown as string[]), '');
    assert.equal(fitNamesTitle(revokedArr as unknown as string[]), '');
    assert.deepEqual(resolveEntityMetadataTitles(revokedObj as never), {
      title: '',
      openGraphTitle: '',
    });
    assert.equal(buildOgTruthCardPath(revokedObj as never), SHARE_IMAGE.url);
    assert.equal(buildOgTruthCardImage(revokedObj as never), SHARE_IMAGE);
    assert.equal(sanitizeProductNotesItemList(revokedObj), undefined);
    assert.deepEqual(buildVerifiedReviewJsonLdNodes(revokedArr as never), []);
    assert.deepEqual(sanitizeVerifiedReviewJsonLdNodes(revokedArr), []);
    assert.deepEqual(sanitizeJsonLdOffers(revokedArr as never, true), []);

    const siteDoc = siteJsonLd('en', 'Desc \uD800', revokedArr as never);
    assert.equal(siteDoc['@context'], 'https://schema.org');
    assert.equal(
      LONE_SURROGATE_RE.test(
        (siteDoc['@graph'][1] as { description: string }).description
      ),
      false
    );

    const merchantDoc = buildMerchantDetailJsonLd(revokedObj as never);
    assert.equal(merchantDoc['@context'], 'https://schema.org');

    // Surrogate-pair-safe truncation in cleanJsonLdText and fitTitle
    const emojiTitle = `${'a'.repeat(18)}📱📱📱`;
    const truncated = cleanJsonLdText(emojiTitle, 19);
    assert.equal(LONE_SURROGATE_RE.test(truncated), false);
    assert.equal(truncated, 'a'.repeat(18));

    const fitted = fitTitle([`${'a'.repeat(10)}📱📱📱📱`], 12);
    assert.equal(LONE_SURROGATE_RE.test(fitted), false);

    // Numeric safety (-0, NaN, Infinity)
    assert.equal(isOgComboShippingPreset(-0), true);
    assert.equal(isOgComboShippingPreset(Number.NaN), false);
    assert.equal(isOgComboMinTrust(-0), true);
    assert.equal(isOgComboMinTrust(Number.POSITIVE_INFINITY), false);
    assert.equal(isOgComboMaxStores(-0), false);
    assert.equal(isOgComboMaxStores(3), true);

    assert.equal(
      shortenName('Apple iPhone 16 Pro', Number.NaN).length <= 1,
      true
    );

    // URL safety
    assert.equal(absoluteUrl('javascript:alert(1)'), SITE_URL);
    assert.equal(absoluteUrl('https://user:pass@rate.vn/x'), SITE_URL);
    assert.equal(absoluteUrl('https://127.0.0.1/admin'), SITE_URL);
    assert.equal(absoluteUrl('/../secret'), SITE_URL);
    assert.equal(safeExternalHttpUrl('http://169.254.169.254/latest'), null);
    assert.equal(safeExternalHttpUrl('https://localhost/test'), null);
    assert.equal(safeExternalHttpUrl('https://example.com/a\uD800b'), null);
  });
});

describe('expert-citations guards', () => {
  it('iterates sparse arrays without probing holes', () => {
    const { proxy: sparseRows, holeProbes } = makeSparseHoleWatchArray(
      makeValidCitationRow()
    );
    const items = normalizeExpertCitationRows(sparseRows);
    assert.deepEqual(holeProbes, []);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.sourceSlug, 'gsmarena');
  });

  it('rejects unsafe keys, hostile inputs, overlong URLs, and invalid dates', () => {
    const revokedObj = makeRevokedObjectProxy();
    const revokedArr = makeRevokedArrayProxy();

    assert.equal(isExpertCitationsMissingSchemaError(revokedObj), false);
    assert.equal(
      isExpertCitationsMissingSchemaError(makeThrowingGetterObject(['code'])),
      false
    );
    assert.deepEqual(normalizeExpertCitationRows(revokedArr), []);

    const unsafeSlugRow = makeValidCitationRow({
      expert_sources: {
        id: 'src-bad',
        slug: '__proto__',
        name: 'Bad',
        domain: 'bad.example',
        source_kind: 'editorial_publication',
        is_active: true,
      },
    });
    const throwingRow = makeThrowingGetterObject([
      'status',
      'id',
      'expert_sources',
      'source_url',
    ]);
    assert.deepEqual(
      normalizeExpertCitationRows([revokedObj, throwingRow, unsafeSlugRow]),
      []
    );

    assert.equal(
      sanitizeCitationUrl(`https://example.com/${'a'.repeat(2100)}`),
      null
    );
    assert.equal(sanitizeCitationUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeCitationUrl('https://user:pass@example.com/r'), null);

    // Extreme years rejected
    assert.equal(formatCitationMonthYear('+275760-09-13T00:00:00Z'), '');
    assert.equal(formatCitationMonthYear('-000001-01-01T00:00:00Z'), '');
    assert.equal(formatCitationMonthYear('2026-08-15T00:00:00Z'), '08/2026');

    // Numeric guards on formatCitationRawScore (strict 5-star policy: no ten-point strings)
    assert.equal(formatCitationRawScore(Number.NaN, 5, 'en'), '');
    assert.equal(
      formatCitationRawScore(4.5, Number.POSITIVE_INFINITY, 'en'),
      ''
    );
    assert.equal(formatCitationRawScore(-1, 5, 'en'), '');
    assert.equal(formatCitationRawScore(-0, 5, 'en'), '0/5');
    assert.equal(formatCitationRawScore(86, 100, 'en'), '86%');

    const apiFromHostile = toApiExpertCitation(
      revokedObj as unknown as ExpertCitationItem
    );
    assert.equal(apiFromHostile.id, '');
    assert.equal(apiFromHostile.raw_score, 0);
  });
});

describe('locale-format guards', () => {
  it('guards against numeric overflow, -0, NaN, Infinity, and hostile Date/options', () => {
    assert.equal(sanitizeCurrencyPriceValue(Number.MAX_VALUE, 'PCT'), 0);
    assert.equal(sanitizeCurrencyPriceValue(Number.NaN, 'VND'), 0);
    assert.equal(sanitizeCurrencyPriceValue(-0, 'VND'), 0);

    const overflowPct = formatListingPrice(Number.MAX_VALUE, 'PCT', 'en');
    assert.equal(overflowPct.includes('Infinity'), false);

    assert.equal(formatNumber(-0, 'vi'), '0');
    assert.equal(formatDecimal(-0, 'vi', 1), '0,0');
    assert.equal(formatPercent(-0, 'en'), '0%');
    assert.equal(formatPlainNumber(-0, 'en'), '0');

    // Hostile Date Proxy with throwing toLocaleDateString
    const hostileDate = new Proxy(new Date('2026-10-10T00:00:00Z'), {
      get(target, prop) {
        if (prop === 'toLocaleDateString' || prop === 'toLocaleString') {
          return () => {
            throw new Error('hijacked date formatter');
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    assert.equal(formatDate(hostileDate, 'en'), 'Oct 10, 2026');
    assert.equal(formatDate(Number.NaN, 'en'), 'Invalid Date');
    assert.equal(formatDate(1e20, 'en'), 'Invalid Date');
    assert.equal(
      formatDate(makeRevokedObjectProxy() as unknown as Date, 'en'),
      'Invalid Date'
    );
    assert.equal(
      formatDate(
        '2026-10-10T00:00:00Z',
        'en',
        makeThrowingGetterObject([
          'month',
          'year',
        ]) as Intl.DateTimeFormatOptions
      ),
      'Oct 10, 2026'
    );

    // Bounded symbol without splitting emoji surrogate pairs
    const longEmojiSymbol = `${'x'.repeat(31)}📱📱`;
    const priceText = formatPriceVnd(1000, 'en', { symbol: longEmojiSymbol });
    assert.equal(LONE_SURROGATE_RE.test(priceText), false);

    assert.equal(toFormatLocale('en\uD800-US'), 'en');
    assert.equal(
      LONE_SURROGATE_RE.test(localizeDecimalPoints('6.1\uD800"', 'cs')),
      false
    );
    assert.equal(
      LONE_SURROGATE_RE.test(localizeMeasuredDecimals('2.6GHz\uDC00', 'cs')),
      false
    );
    assert.equal(
      LONE_SURROGATE_RE.test(collapseWhitespace('a \uD800 b', 'en')),
      false
    );
  });
});

describe('spec-localizer guards', () => {
  it('truncates long values without splitting UTF-16 surrogate pairs and survives hostile inputs', () => {
    const straddlingEmoji = `${'a'.repeat(1999)}📱tail`;
    const localized = localizeSpecValue(straddlingEmoji, 'en');
    assert.equal(LONE_SURROGATE_RE.test(localized), false);
    assert.equal(localized.length, 1999);

    assert.equal(localizeSpecValue(Number.NaN, 'en'), '-');
    assert.equal(localizeSpecValue(Number.POSITIVE_INFINITY, 'en'), '-');
    assert.equal(localizeSpecValue(-0, 'en'), '0');
    assert.equal(localizeSpecValue('__proto__', 'en'), '-');

    const hostileUi = makeThrowingGetterObject([
      'groups',
      'sectionBadge',
      'cellularNo5gGroup',
    ]);
    assert.equal(specGroupHeading(hostileUi as never, 'display'), '');
    assert.equal(
      specGroupHeading(getSpecUiDictionary('en'), '__proto__' as never),
      ''
    );
    assert.equal(
      specGroupHeading(getSpecUiDictionary('en'), 'toString' as never),
      ''
    );
    assert.equal(
      specSectionBadge(hostileUi as never, Number.NaN),
      '0 nhóm thông số'
    );
    assert.equal(
      specSectionBadge(getSpecUiDictionary('en'), -5),
      '0 spec groups'
    );

    assert.equal(
      getSpecUiDictionary('en', makeRevokedObjectProxy() as never).yes,
      'Yes'
    );
    assert.deepEqual(untranslatedViWords(null as unknown as string), []);
    assert.equal(localizeStoredVndAmounts(null as unknown as string, 'en'), '');
    assert.equal(normalizeStorageExpansion(null as unknown as string), '');
    assert.equal(
      LONE_SURROGATE_RE.test(
        localizedSpecValue('OLED \uD800 display', 'en').text
      ),
      false
    );
  });
});

describe('product-spec-rows guards', () => {
  it('iterates sparse arrays without probing holes', () => {
    const { proxy: sparseValues, holeProbes: valProbes } =
      makeSparseHoleWatchArray('120 Hz');
    assert.equal(compareRowIsShown(sparseValues, false), true);
    assert.deepEqual(valProbes, []);

    const { proxy: sparseParts, holeProbes: partsProbes } =
      makeSparseHoleWatchArray('Titanium frame');
    assert.equal(localizeSpecParts(sparseParts, 'en').value, 'Titanium frame');
    assert.deepEqual(partsProbes, []);

    const { proxy: sparseGroups, holeProbes: groupProbes } =
      makeSparseHoleWatchArray('display');
    const built = buildProductSpecGroups({
      specs: { display: { resolution: '2556 x 1179' } } as never,
      keySpecs: null,
      product: {},
      template: { groups: sparseGroups } as never,
      ui: getSpecUiDictionary('en'),
      locale: 'en',
    });
    assert.deepEqual(groupProbes, []);
    assert.equal(built.length, 1);
    assert.equal(built[0]?.group, 'display');
  });

  it('rejects negative physical measurements, revoked Proxies, throwing getters, and lone surrogates', () => {
    const revokedObj = makeRevokedObjectProxy();
    const revokedArr = makeRevokedArrayProxy();

    assert.equal(
      compareRowIsShown(revokedArr as unknown as string[], false),
      false
    );
    assert.deepEqual(localizeSpecParts(revokedArr as never, 'en'), {
      value: '',
    });
    assert.deepEqual(buildProductSpecGroups(revokedObj as never), []);
    assert.equal(isEmptySpecValue('\uD800'), true);
    assert.equal(known5g('yes\uD800', 'no\uDC00'), null);

    const built = buildProductSpecGroups({
      specs: {
        display: {
          size_inch: -6.7,
          refresh_rate_hz: Number.NaN,
          ppi: Number.POSITIVE_INFINITY,
        },
        battery: {
          capacity_mah: -5000,
          fast_charging_w: -65,
        },
        regulatory: {
          sar_head: -1.2,
          sar_body: Number.NaN,
        },
      } as never,
      keySpecs: makeThrowingGetterObject([
        'screen',
        'chip',
        'battery',
      ]) as never,
      product: {
        screen_size_inch: -6.1,
        ram_gb: -8,
        storage_gb: -256,
        battery_mah: -4000,
      },
      template: {
        groups: ['display', 'hardware', 'battery', 'regulatory', '__proto__'],
      } as never,
      ui: getSpecUiDictionary('en'),
      locale: 'en',
    });
    assert.deepEqual(built, []);
  });
});

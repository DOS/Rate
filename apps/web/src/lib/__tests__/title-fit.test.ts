/**
 * DOS/Rate#2252: a `<title>` is at most 65 characters. A versus title cut as one string lost its
 * second product and a long name lost the size that told two variants apart; now every side keeps a
 * share, a cut falls on a word boundary, and the size or storage stays.
 */
import assert from 'node:assert/strict';
import { MAX_TITLE_LENGTH, fitNamesTitle, shortenName } from '../seo';
import { formatProductDisplayTitle } from '../product-display-title';
import { assertLinearTime } from './timing';

function testShortenName() {
  // A name that fits is untouched.
  assert.equal(shortenName('Apple iPhone 16', 65), 'Apple iPhone 16');
  assert.equal(
    shortenName('  Apple\u0000   iPhone 16 ', 65),
    'Apple iPhone 16'
  );
  // The category word goes first, so the product survives.
  assert.equal(
    shortenName('Đồng hồ thông minh Apple Watch Ultra 2 64GB 49mm', 32),
    'Apple Watch Ultra 2 64GB 49mm'
  );
  // Still too long: the head is cut at a word boundary and the size stays.
  const cut = shortenName(
    'Laptop Apple MacBook Pro M5 Max Neural Accelerators Extra Long Marketing Words 16 inch',
    50
  );
  assert.ok(cut.length <= 50, cut);
  assert.ok(cut.endsWith('… 16 inch'), cut);
  assert.ok(!/\s…/.test(cut), 'no space before the ellipsis');
  assert.match(cut, /^Apple MacBook Pro M5 Max/);
  // The storage and the screen both stay.
  const watch = shortenName(
    'Apple Watch Ultra 2 Titanium Case Alpine Loop Large Edition 64GB 49mm',
    40
  );
  assert.ok(watch.length <= 40, watch);
  assert.ok(watch.endsWith('… 64GB 49mm'), watch);
  // A bare number is part of the name unless it sizes a unit word: "Ultra 2" stays whole.
  const ultra = shortenName(
    'Apple Watch Ultra Titanium Case Alpine Loop Large Edition Ultra 2',
    30
  );
  assert.ok(ultra.length <= 30, ultra);
  assert.ok(!ultra.endsWith('… 2'), ultra);
  // No room for both head and size: the name wins, still within the limit.
  const tight = shortenName(
    'Samsung Galaxy Watch Classic 46mm 64GB 49mm 14 inch',
    12
  );
  assert.ok(tight.length <= 12, tight);
  assert.ok(tight.endsWith('…'), tight);
  // One long word is cut by whole code points, never mid-surrogate.
  const word = shortenName('😀'.repeat(30), 11);
  assert.ok(word.length <= 11 && word.endsWith('…'), word);
  assert.doesNotMatch(word, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  // A place name has no size: cut at a word boundary.
  const place = shortenName(
    "Henry' Apartment #Luxury 2BR Golf Expo Floor 10th Hanoi Long Bien",
    40
  );
  assert.ok(place.length <= 40 && place.endsWith('…'), place);
  assert.ok(!/ …$/.test(place));
}

function testFitNamesTitle() {
  // Two short names: joined as they are.
  assert.equal(
    fitNamesTitle(['iPhone 16', 'Galaxy S25']),
    'iPhone 16 vs Galaxy S25'
  );
  // The two products of the audit: both survive, within the limit.
  const watch = fitNamesTitle([
    'Đồng hồ thông minh Apple Watch Ultra 2 64GB 49mm',
    'Đồng hồ thông minh Huawei Watch Fit 5 Pro',
  ]);
  assert.ok(watch.length <= MAX_TITLE_LENGTH, watch);
  assert.match(watch, /Apple Watch Ultra 2/);
  assert.match(watch, /Huawei Watch Fit 5/);
  assert.equal(watch.split(' vs ').length, 2);

  const monitor = fitNamesTitle([
    'Màn hình Dell Ultrasharp U2424H 23.8 inch Full HD IPS 120Hz',
    'Màn hình LG 27U631A-BATVQ 27 inch Full HD IPS',
  ]);
  assert.ok(monitor.length <= MAX_TITLE_LENGTH, monitor);
  assert.match(monitor, /Dell Ultrasharp U2424H/);
  assert.match(monitor, /LG 27U631A-BATVQ/);

  // Long place names: both present, cut at word boundaries.
  const places = fitNamesTitle([
    "Henry' Apartment #Luxury 2BR Golf Expo Floor 10th View Panorama Hanoi",
    "Henry's Apartment #Deluxe 3BR Golf Expo Floor 12th View Panorama Hanoi",
  ]);
  assert.ok(places.length <= MAX_TITLE_LENGTH, places);
  assert.equal(places.split(' vs ').length, 2);
  for (const side of places.split(' vs ')) assert.ok(side.length > 10, places);

  // A short side gives its unused room to the long one.
  const lopsided = fitNamesTitle([
    'iPhone 16',
    'Samsung Galaxy S25 Ultra Titanium Silverblue Special Collectors Edition 512GB',
  ]);
  assert.ok(lopsided.length <= MAX_TITLE_LENGTH, lopsided);
  assert.ok(
    lopsided.startsWith('iPhone 16 vs Samsung Galaxy S25 Ultra'),
    lopsided
  );
  // Never longer than the limit, whatever the names.
  for (const max of [20, 30, 45, 65]) {
    const t = fitNamesTitle(['A'.repeat(80), 'B'.repeat(80)], max);
    assert.ok(t.length <= max, `${max}: ${t.length}`);
  }
  assert.equal(fitNamesTitle([]), '');

  // DOS/Rate#2921: sibling versus pages whose names differ only in the screen size keep
  // distinct titles when the storage ("36GB/2TB") trails the size.
  const pair = (inch: string) =>
    fitNamesTitle([
      `Apple MacBook Pro M5 Max 32-core GPU ${inch} inch 36GB/2TB`,
      'Apple MacBook Pro M5 Pro 16 inch 24GB/1TB',
    ]);
  const p14 = pair('14');
  const p16 = pair('16');
  assert.ok(p14.length <= MAX_TITLE_LENGTH, p14);
  assert.ok(p16.length <= MAX_TITLE_LENGTH, p16);
  assert.notEqual(p14, p16, `${p14} | ${p16}`);
  assert.match(p14, /14 inch/);
  assert.match(p16, /16 inch/);
  assert.equal(p14.split(' vs ').length, 2);
  // Two different names that share a head stay apart through the size.
  assert.notEqual(
    shortenName('Apple MacBook Pro M5 Max 32-core GPU 14 inch 36GB/2TB', 30),
    shortenName('Apple MacBook Pro M5 Max 32-core GPU 16 inch 36GB/2TB', 30)
  );
  // A combined storage token counts as a tail token.
  assert.ok(
    shortenName(
      'Apple MacBook Pro M5 Max Extra Long Name 36GB/2TB',
      30
    ).endsWith('… 36GB/2TB')
  );
  // Linear on a long run of storage-like tokens (growth ratio, DOS/Rate#3117).
  assertLinearTime(
    'shortenName on storage-like tokens',
    (count) => {
      const name = `Acme ${'1GB/2TB '.repeat(count)}`;
      return () => shortenName(name, 30);
    },
    20_000
  );

  // DOS/Rate#2976: sibling MacBook versus pairs keep Max/Pro/Air and screen sizes distinct.
  const siblingPairs: readonly (readonly [string, string, RegExp, RegExp])[] = [
    [
      'Apple MacBook Pro M5 Max 14 inch',
      'Apple MacBook Pro M5 Pro 16 inch',
      /\bMax\b.*\b14 inch\b/,
      /\bPro\b.*\b16 inch\b/,
    ],
    [
      'Apple MacBook Pro M5 Max 14 inch',
      'Apple MacBook Pro M5 Max 16 inch',
      /\bMax\b.*\b14 inch\b/,
      /\bMax\b.*\b16 inch\b/,
    ],
    [
      'Apple MacBook Air M5 13 inch',
      'Apple MacBook Pro M5 Max 16 inch',
      /\bAir\b.*\b13 inch\b/,
      /\bMax\b.*\b16 inch\b/,
    ],
    [
      'Apple MacBook Air M5 13 inch',
      'Apple MacBook Pro M5 Pro 16 inch',
      /\bAir\b.*\b13 inch\b/,
      /\bPro\b.*\b16 inch\b/,
    ],
    [
      'Apple MacBook Pro M5 Max 16 inch',
      'Apple MacBook Pro M5 Pro 16 inch',
      /\bMax\b.*\b16 inch\b/,
      /\bPro\b.*\b16 inch\b/,
    ],
  ];
  const siblingTitles = siblingPairs.map(([a, b]) => fitNamesTitle([a, b]));
  assert.equal(
    new Set(siblingTitles).size,
    siblingPairs.length,
    `Expected all sibling titles distinct: ${siblingTitles.join(' | ')}`
  );
  for (let i = 0; i < siblingPairs.length; i++) {
    const title = siblingTitles[i]!;
    const [, , leftRe, rightRe] = siblingPairs[i]!;
    assert.ok(title.length <= MAX_TITLE_LENGTH, title);
    const sides = title.split(' vs ');
    assert.equal(sides.length, 2, title);
    assert.match(sides[0]!, leftRe, title);
    assert.match(sides[1]!, rightRe, title);
  }

  // Same 5 pairs with display-title category prefix, GPU cores, and RAM/storage blobs.
  const fullDisplayPairs: readonly (readonly [
    string,
    string,
    RegExp,
    RegExp,
  ])[] = [
    [
      'Laptop Apple MacBook Pro M5 Max 32-core GPU 14 inch 36GB/2TB',
      'Laptop Apple MacBook Pro M5 Pro 20-core GPU 16 inch 24GB/1TB',
      /\bMax\b.*\b14 inch\b/,
      /\bPro\b.*\b16 inch\b/,
    ],
    [
      'Laptop Apple MacBook Pro M5 Max 32-core GPU 14 inch 36GB/2TB',
      'Laptop Apple MacBook Pro M5 Max 40-core GPU 16 inch 48GB/4TB',
      /\bMax\b.*\b14 inch\b/,
      /\bMax\b.*\b16 inch\b/,
    ],
    [
      'Laptop Apple MacBook Air M5 10-core GPU 13 inch 16GB/512GB',
      'Laptop Apple MacBook Pro M5 Max 32-core GPU 16 inch 36GB/2TB',
      /\bAir\b.*\b13 inch\b/,
      /\bMax\b.*\b16 inch\b/,
    ],
    [
      'Laptop Apple MacBook Air M5 10-core GPU 13 inch 16GB/512GB',
      'Laptop Apple MacBook Pro M5 Pro 20-core GPU 16 inch 24GB/1TB',
      /\bAir\b.*\b13 inch\b/,
      /\bPro\b.*\b16 inch\b/,
    ],
    [
      'Laptop Apple MacBook Pro M5 Max 32-core GPU 16 inch 36GB/2TB',
      'Laptop Apple MacBook Pro M5 Pro 20-core GPU 16 inch 24GB/1TB',
      /\bMax\b.*\b16 inch\b/,
      /\bPro\b.*\b16 inch\b/,
    ],
  ];
  const fullDisplayTitles = fullDisplayPairs.map(([a, b]) =>
    fitNamesTitle([a, b])
  );
  assert.equal(
    new Set(fullDisplayTitles).size,
    fullDisplayPairs.length,
    `Expected all full display sibling titles distinct: ${fullDisplayTitles.join(' | ')}`
  );
  for (let i = 0; i < fullDisplayPairs.length; i++) {
    const title = fullDisplayTitles[i]!;
    const [, , leftRe, rightRe] = fullDisplayPairs[i]!;
    assert.ok(title.length <= MAX_TITLE_LENGTH, title);
    const sides = title.split(' vs ');
    assert.equal(sides.length, 2, title);
    assert.match(sides[0]!, leftRe, title);
    assert.match(sides[1]!, rightRe, title);
  }

  // Same-model same-size siblings that differ only in storage or long-prefix CPU tier stay distinct.
  const storageOnly = fitNamesTitle([
    'Apple MacBook Pro M5 Max 16 inch 36GB/2TB',
    'Apple MacBook Pro M5 Max 16 inch 48GB/4TB',
  ]);
  assert.ok(storageOnly.length <= MAX_TITLE_LENGTH, storageOnly);
  assert.match(storageOnly, /36GB\/2TB/);
  assert.match(storageOnly, /48GB\/4TB/);

  const longPrefixTiers = fitNamesTitle([
    'Dell Precision 5690 Mobile Workstation Core Ultra 9 16 inch',
    'Dell Precision 5690 Mobile Workstation Core Ultra 7 16 inch',
  ]);
  assert.ok(longPrefixTiers.length <= MAX_TITLE_LENGTH, longPrefixTiers);
  assert.match(longPrefixTiers, /Ultra 9/);
  assert.match(longPrefixTiers, /Ultra 7/);

  // Tight single-name shortenName keeps Max/Pro distinct even at 30 chars.
  const shortMax = shortenName(
    'Apple MacBook Pro M5 Max 32-core GPU 14 inch 36GB/2TB',
    30
  );
  const shortPro = shortenName(
    'Apple MacBook Pro M5 Pro 20-core GPU 14 inch 24GB/1TB',
    30
  );
  assert.ok(shortMax.length <= 30, shortMax);
  assert.ok(shortPro.length <= 30, shortPro);
  assert.match(shortMax, /\bMax\b.*14 inch/);
  assert.match(shortPro, /\bPro\b.*14 inch/);
}

function testLaptopSpecBlobAndVariants() {
  // The importer's GPU value is a sentence; it must not push the size out of the title.
  const gpu =
    '32-core GPU with Neural Accelerators and hardware-accelerated ray tracing; 153GB/s memory bandwidth';
  const titleOf = (inch: string) => {
    const display = formatProductDisplayTitle(
      {
        name: `Apple MacBook Pro M5 Max ${inch} inch`,
        brand: 'Apple',
        model_key: `apple:macbook-pro-m5-max-${inch}-inch:2048gb`,
        slug: `apple-macbook-pro-m5-max-${inch}-inch`,
        specifications: {
          category_slug: 'laptops',
          hardware: { chipset: 'Apple M5 Max', gpu },
        },
      } as never,
      'vi',
      { categorySlug: 'laptops' }
    );
    return { display, title: shortenName(display, MAX_TITLE_LENGTH, 'vi') };
  };
  const a = titleOf('14');
  const b = titleOf('16');
  assert.doesNotMatch(a.display, /hardware-accelerated|153GB\/s/);
  assert.match(a.display, /32-core GPU/);
  assert.ok(a.title.length <= MAX_TITLE_LENGTH, a.title);
  assert.notEqual(
    a.title,
    b.title,
    'the 14 and 16 inch pages no longer share a title'
  );
  assert.match(a.title, /14 inch/);
  assert.match(b.title, /16 inch/);
  // A plain hardware value is unchanged.
  const plain = formatProductDisplayTitle(
    {
      name: 'Asus ROG Strix G16 16 inch',
      brand: 'Asus',
      model_key: 'asus:rog-strix-g16:unknown',
      slug: 'asus-rog-strix-g16',
      specifications: {
        category_slug: 'laptops',
        hardware: {
          chipset: 'Intel Core i9-14900HX',
          gpu: 'NVIDIA GeForce RTX 4060, 8GB',
        },
      },
    } as never,
    'vi',
    { categorySlug: 'laptops' }
  );
  assert.match(plain, /RTX 4060, 8GB/);
}

console.warn('🧪 title fit suite (DOS/Rate#2252)');
testShortenName();
testFitNamesTitle();
testLaptopSpecBlobAndVariants();
console.warn('  ✅ title fit suite passed');

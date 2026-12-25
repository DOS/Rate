import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import ProductImage, {
  resolveProductImageCandidates,
} from '../elementary/ProductImage';
import ThumbImage from '../elementary/ThumbImage';
import { nextUnfailedImage } from '@/lib/image-placeholder';
import { deviceImageSrcSet } from '@/lib/device-images';

const webSrc = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(webSrc, rel), 'utf8');

function extractAttr(html: string, attr: string): string | null {
  const match = new RegExp(`\\b${attr}="([^"]*)"`, 'i').exec(html);
  return match ? match[1]!.replace(/&amp;/g, '&') : null;
}

test('ProductImage with resizeWidth renders resized CDN URLs for every supported host', () => {
  const cases = [
    [
      'HP Widen',
      'https://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png',
      128,
      'https://hp.widen.net/content/mvxymilc3s/webp/mvxymilc3s.webp?w=128',
    ],
    [
      'Shopee',
      'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7',
      280,
      'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7_tn',
    ],
    [
      'Tiki',
      'https://salt.tikicdn.com/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg',
      128,
      'https://salt.tikicdn.com/cache/200x200/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg',
    ],
    [
      'FPT Shop',
      'https://cdn2.fptshop.com.vn/unsafe/oppo_reno_16_f_bac_3741183f3e.png',
      280,
      'https://cdn2.fptshop.com.vn/unsafe/280x0/filters:format(webp)/oppo_reno_16_f_bac_3741183f3e.png',
    ],
    [
      'CellphoneS /x/',
      'https://cdn2.cellphones.com.vn/x/media/catalog/product/g/r/group_954.png',
      128,
      'https://cdn2.cellphones.com.vn/128x/media/catalog/product/g/r/group_954.png',
    ],
    [
      'CellphoneS /insecure/',
      'https://cdn2.cellphones.com.vn/insecure/rs:fill:1028:1028/enlarge:1/q:100/plain/https://cellphones.com.vn/media/catalog/product/r/e/redmi-note-15-series-1_3.jpg',
      280,
      'https://cdn2.cellphones.com.vn/280x/media/catalog/product/r/e/redmi-note-15-series-1_3.jpg',
    ],
  ] as const;

  for (const [label, original, resizeWidth, expected] of cases) {
    const html = renderToStaticMarkup(
      <ProductImage src={original} resizeWidth={resizeWidth} alt={label} />
    );
    assert.equal(extractAttr(html, 'src'), expected, `${label} resized src`);
  }

  // Without resizeWidth (or with invalid resizeWidth), original URL is untouched.
  const widenOrig =
    'https://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png';
  for (const width of [undefined, 0, -48, Number.NaN]) {
    const html = renderToStaticMarkup(
      <ProductImage src={widenOrig} resizeWidth={width} alt="raw" />
    );
    assert.equal(extractAttr(html, 'src'), widenOrig);
  }
});

test('broken resized CDN URL falls back to original src before secondary fallbackSrcs', () => {
  const original = 'https://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png';
  const expectedResized =
    'https://hp.widen.net/content/mvxymilc3s/webp/mvxymilc3s.webp?w=128';
  const secondaryFallback = 'https://cdn.example.com/backup-phone.jpg';

  // Even if original appears again in fallbackSrcs, it is deduplicated cleanly.
  const resolved = resolveProductImageCandidates(
    original,
    [original, secondaryFallback],
    128
  );
  assert.equal(resolved.safeSrc, original);
  assert.equal(resolved.safeResizedPrimary, expectedResized);
  assert.deepEqual(resolved.candidates, [
    expectedResized,
    original,
    secondaryFallback,
  ]);

  // Step 0: initial attempt is the resized URL.
  assert.equal(nextUnfailedImage(resolved.candidates, []), expectedResized);
  // Step 1: resized URL fails -> falls back to original URL first.
  assert.equal(
    nextUnfailedImage(resolved.candidates, [expectedResized]),
    original
  );
  // Step 2: original URL also fails -> falls back to secondary fallbackSrcs.
  assert.equal(
    nextUnfailedImage(resolved.candidates, [expectedResized, original]),
    secondaryFallback
  );
  // Step 3: all candidates fail -> null (triggers placeholder fallback).
  assert.equal(
    nextUnfailedImage(resolved.candidates, [
      expectedResized,
      original,
      secondaryFallback,
    ]),
    null
  );

  // Unknown host produces no extra resized candidate.
  const unknown = 'https://cdn.tgdd.vn/Products/Images/42/demo.jpg';
  const unknownResolved = resolveProductImageCandidates(
    unknown,
    [secondaryFallback],
    128
  );
  assert.equal(unknownResolved.safeResizedPrimary, null);
  assert.deepEqual(unknownResolved.candidates, [unknown, secondaryFallback]);
});

test('ProductImage keeps local device srcSet intact when resizeWidth is set and omits stale srcSet on resized remote URLs', () => {
  const localSrc = '/img/devices/apple-iphone-16-128gb.jpg';
  const localSrcSet = deviceImageSrcSet(localSrc) ?? undefined;
  assert.ok(localSrcSet, 'fixture local device must have a deviceImageSrcSet');
  const localHtml = renderToStaticMarkup(
    <ProductImage
      src={localSrc}
      srcSet={localSrcSet}
      sizes="200px"
      resizeWidth={280}
      alt="iPhone 16"
    />
  );
  assert.equal(extractAttr(localHtml, 'src'), localSrc);
  assert.equal(extractAttr(localHtml, 'srcset'), localSrcSet);

  const remoteHtml = renderToStaticMarkup(
    <ProductImage
      src="https://cdn2.fptshop.com.vn/unsafe/demo.png"
      srcSet="https://cdn2.fptshop.com.vn/unsafe/demo.png 800w"
      resizeWidth={280}
      alt="Remote"
    />
  );
  assert.equal(
    extractAttr(remoteHtml, 'src'),
    'https://cdn2.fptshop.com.vn/unsafe/280x0/filters:format(webp)/demo.png'
  );
  assert.equal(extractAttr(remoteHtml, 'srcset'), null);
});

test('ThumbImage automatically sizes supported CDN thumbnails at ~3x display width', () => {
  const radarHtml = renderToStaticMarkup(
    <ThumbImage
      src="https://cdn2.cellphones.com.vn/x/media/catalog/product/g/r/group_954.png"
      alt="Radar"
      size={48}
    />
  );
  assert.equal(
    extractAttr(radarHtml, 'src'),
    'https://cdn2.cellphones.com.vn/144x/media/catalog/product/g/r/group_954.png'
  );

  const rankedDealHtml = renderToStaticMarkup(
    <ThumbImage
      src="https://cdn2.fptshop.com.vn/unsafe/oppo_reno_16_f_bac_3741183f3e.png"
      alt="Deal"
      size={80}
    />
  );
  assert.equal(
    extractAttr(rankedDealHtml, 'src'),
    'https://cdn2.fptshop.com.vn/unsafe/240x0/filters:format(webp)/oppo_reno_16_f_bac_3741183f3e.png'
  );
});

test('ProductImage preserves logoClassName on resized Widen logo URLs and drops srcSet before failing src', () => {
  const widenLogoHtml = renderToStaticMarkup(
    <ProductImage
      src="https://hp.widen.net/content/mvxymilc3s/png/brand-logo.png"
      resizeWidth={128}
      className="h-full w-full object-cover"
      logoClassName="object-contain"
      alt="Brand logo"
    />
  );
  assert.equal(
    extractAttr(widenLogoHtml, 'src'),
    'https://hp.widen.net/content/mvxymilc3s/webp/mvxymilc3s.webp?w=128'
  );
  assert.equal(extractAttr(widenLogoHtml, 'class'), 'object-contain');

  const productImageSrc = read('components/elementary/ProductImage.tsx');
  assert.match(
    productImageSrc,
    /if\s*\(safeSrcSet\)\s*\{\s*setSrcSetFailedFor\(current\);/,
    'ProductImage must drop srcSet and retry original src before marking src failed'
  );
});

test('list thumbnail call sites wire resizeWidth and store-image-url stays clean', () => {
  const wiredFiles = [
    ['components/product/ProductCard.tsx', /\bresizeWidth=\{280\}/],
    [
      'components/leaderboard/LeaderboardHubSsrFacade.tsx',
      /\bresizeWidth=\{128\}/,
    ],
    ['components/leaderboard/LeaderboardHubShell.tsx', /\bresizeWidth=\{128\}/],
    ['components/leaderboard/LeaderboardExplorer.tsx', /\bresizeWidth=\{128\}/],
    ['components/compare/CompareTrayBarContent.tsx', /\bresizeWidth=\{128\}/],
    ['components/elementary/ThumbImage.tsx', /\bresizeWidth=\{resizeWidth\}/],
    ['app/[locale]/page.tsx', /\bresizeWidth=\{128\}/],
    ['app/[locale]/merchants/[id]/page.tsx', /\bresizeWidth=\{128\}/],
  ] as const;

  for (const [rel, pattern] of wiredFiles) {
    const src = read(rel);
    assert.match(src, pattern, `${rel} must pass resizeWidth to ProductImage`);
  }

  const helperSrc = read('lib/store-image-url.ts');
  assert.doesNotMatch(
    helperSrc,
    /[\u2013\u2014]|&[mn]dash;/i,
    'store-image-url.ts must not contain em/en dashes'
  );
  assert.doesNotMatch(
    helperSrc,
    /\/10\b/,
    'store-image-url.ts must not contain /10 score display'
  );
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { buildContentSecurityPolicy } from '../csp';
import { sanitizeMerchantLogoUrl } from '../merchant-logo';
import { buildPlacePhotoPublicUrl } from '../place-photo-urls';
import {
  CF_IMAGE_HOST,
  CF_IMAGE_TRANSFORM_WIDTHS,
  REVIEW_IMAGE_HOST_ALLOWLIST,
  isAllowedReviewImageHost,
  isCfImageTransformEnabled,
  sizedStoreImageUrl,
  storeImageSrcSet,
} from '../rate-domain-core';

const SAMPLE_HASH =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SAMPLE_PRODUCT_URL = `https://cdn.rate.vn/products/cdn2.cellphones.com.vn/${SAMPLE_HASH}`;
const SAMPLE_TGDD_URL = `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}`;
const SAMPLE_MERCHANT_LOGO =
  'https://cdn.rate.vn/logos/merchants/merchant-123.webp?v=a1b2c3d4';
const SAMPLE_BUSINESS_LOGO =
  'https://cdn.rate.vn/logos/businesses/business-456.webp?v=deadbeef';

const cfTransformUrl = (productPath: string, width: number) =>
  `https://cdn.rate.vn/cdn-cgi/image/width=${width},fit=scale-down,quality=80,format=auto,onerror=redirect${productPath}`;

const prevTransformEnv = process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM;

function restoreTransformEnv(): void {
  if (prevTransformEnv === undefined) {
    delete process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM;
  } else {
    process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM = prevTransformEnv;
  }
}

describe('Phase 2 Cloudflare R2 (cdn.rate.vn) allowlist and loader', () => {
  afterEach(() => {
    restoreTransformEnv();
  });

  it('explicitly allowlists https://cdn.rate.vn in next.config.mjs while keeping unoptimized: true and existing hosts', () => {
    const configPath = path.resolve(__dirname, '../../../next.config.mjs');
    const source = fs.readFileSync(configPath, 'utf8');
    assert.match(source, /\bunoptimized:\s*true\b/);
    assert.match(
      source,
      /protocol:\s*["']https["']\s*,\s*hostname:\s*["']cdn\.rate\.vn["']/
    );
    assert.match(
      source,
      /protocol:\s*["']https["']\s*,\s*hostname:\s*["']\*["']/
    );
    assert.match(
      source,
      /protocol:\s*["']http["']\s*,\s*hostname:\s*["']127\.0\.0\.1["']/
    );
  });

  it('keeps CSP img-src allowing https: (covering https://cdn.rate.vn)', () => {
    const policy = buildContentSecurityPolicy('n0nce');
    assert.ok(policy.includes("img-src 'self' data: blob: https:"));
  });

  it('allowlists cdn.rate.vn in REVIEW_IMAGE_HOST_ALLOWLIST and rejects spoofed hosts', () => {
    assert.equal(CF_IMAGE_HOST, 'cdn.rate.vn');
    assert.deepEqual(CF_IMAGE_TRANSFORM_WIDTHS, [200, 400, 600, 800]);
    assert.ok(REVIEW_IMAGE_HOST_ALLOWLIST.includes('cdn.rate.vn'));
    assert.equal(isAllowedReviewImageHost('cdn.rate.vn'), true);
    assert.equal(
      isAllowedReviewImageHost('gulptwduchsjcsbndmua.supabase.co'),
      true
    );
    assert.equal(
      isAllowedReviewImageHost('oyajkbadsykigtfrpdpg.supabase.co'),
      true
    );
    for (const badHost of [
      'sub.cdn.rate.vn',
      'evil-cdn.rate.vn',
      'cdn.rate.vn.evil.com',
      '.cdn.rate.vn',
      'cdn..rate.vn',
      'cdn.rate.vn.',
      'cdn.rate.vn\uD800',
    ]) {
      assert.equal(isAllowedReviewImageHost(badHost), false, badHost);
    }
    assert.equal(
      buildPlacePhotoPublicUrl('place-1/photo.webp', 'https://cdn.rate.vn'),
      null
    );
    assert.equal(
      buildPlacePhotoPublicUrl(
        'place-1/photo.webp',
        'https://sub.cdn.rate.vn'
      ),
      null
    );
  });

  it('accepts versioned R2 merchant and business logo URLs in sanitizeMerchantLogoUrl', () => {
    assert.equal(
      sanitizeMerchantLogoUrl(SAMPLE_MERCHANT_LOGO),
      SAMPLE_MERCHANT_LOGO
    );
    assert.equal(
      sanitizeMerchantLogoUrl(SAMPLE_BUSINESS_LOGO),
      SAMPLE_BUSINESS_LOGO
    );
    for (const badLogo of [
      'http://cdn.rate.vn/logos/merchants/merchant-123.webp?v=a1b2c3d4',
      'https://user:pass@cdn.rate.vn/logos/merchants/merchant-123.webp?v=a1b2c3d4',
      'https://cdn.rate.vn:8443/logos/merchants/merchant-123.webp?v=a1b2c3d4',
      'https://cdn.rate.vn/logos/../products/a.webp',
    ]) {
      assert.equal(sanitizeMerchantLogoUrl(badLogo), null, badLogo);
    }
  });

  it('fails closed in isCfImageTransformEnabled unless NEXT_PUBLIC_CF_IMAGE_TRANSFORM === "1"', () => {
    for (const offValue of [undefined, '', '0', 'true', '1 ', ' 1', 'yes']) {
      if (offValue === undefined) {
        delete process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM;
      } else {
        process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM = offValue;
      }
      assert.equal(
        isCfImageTransformEnabled(),
        false,
        `expected false for ${JSON.stringify(offValue)}`
      );
    }
    process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM = '1';
    assert.equal(isCfImageTransformEnabled(), true);
    assert.equal(isCfImageTransformEnabled(false), false);
    process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM = '0';
    assert.equal(isCfImageTransformEnabled(true), true);
  });

  it('leaves cdn.rate.vn URLs untouched when Cloudflare transforms are disabled', () => {
    delete process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM;
    assert.equal(
      sizedStoreImageUrl(SAMPLE_PRODUCT_URL, 200),
      SAMPLE_PRODUCT_URL
    );
    assert.equal(
      sizedStoreImageUrl(SAMPLE_PRODUCT_URL, 200, { cfImageTransform: true }),
      cfTransformUrl(`/products/cdn2.cellphones.com.vn/${SAMPLE_HASH}`, 200)
    );
    assert.equal(
      storeImageSrcSet(SAMPLE_PRODUCT_URL, { intrinsicWidth: 1000 }),
      null
    );
    assert.equal(
      storeImageSrcSet(SAMPLE_PRODUCT_URL, {
        cfImageTransform: true,
        intrinsicWidth: 400,
      }),
      [200, 400]
        .map(
          (w) =>
            `${cfTransformUrl(`/products/cdn2.cellphones.com.vn/${SAMPLE_HASH}`, w)} ${w}w`
        )
        .join(', ')
    );
  });

  it('snaps sizedStoreImageUrl to the 4 WAF-locked presets for eligible product paths only', () => {
    process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM = '1';
    const expectedPath = `/products/cdn.tgdd.vn/${SAMPLE_HASH}`;
    const widthCases: ReadonlyArray<readonly [number, number]> = [
      [Number.NaN, 200],
      [-5, 200],
      [0, 200],
      [5, 200],
      [128, 200],
      [200, 200],
      [201, 400],
      [280, 400],
      [400, 400],
      [401, 600],
      [600, 600],
      [601, 800],
      [800, 800],
      [1024, 800],
    ];
    for (const [inputWidth, expectedPreset] of widthCases) {
      assert.equal(
        sizedStoreImageUrl(SAMPLE_TGDD_URL, inputWidth),
        cfTransformUrl(expectedPath, expectedPreset),
        `width ${inputWidth} -> ${expectedPreset}`
      );
    }

    assert.equal(
      sizedStoreImageUrl(
        `https://cdn.rate.vn:443/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
        400
      ),
      cfTransformUrl(expectedPath, 400),
      'explicit default port 443 is accepted'
    );

    for (const nonBoolOverride of ['false', 0, null] as const) {
      assert.equal(
        sizedStoreImageUrl(SAMPLE_TGDD_URL, 400, {
          cfImageTransform: nonBoolOverride as unknown as boolean,
        }),
        SAMPLE_TGDD_URL,
        `non-boolean override must fail closed: ${String(nonBoolOverride)}`
      );
      assert.equal(
        storeImageSrcSet(SAMPLE_TGDD_URL, {
          cfImageTransform: nonBoolOverride as unknown as boolean,
          intrinsicWidth: 1000,
        }),
        null,
        `non-boolean override must fail closed in srcSet: ${String(nonBoolOverride)}`
      );
    }
    assert.equal(
      sizedStoreImageUrl(SAMPLE_TGDD_URL, 400, { cfImageTransform: false }),
      SAMPLE_TGDD_URL
    );
    assert.equal(
      storeImageSrcSet(SAMPLE_TGDD_URL, {
        cfImageTransform: false,
        intrinsicWidth: 1000,
      }),
      null
    );

    const ineligibleUrls = [
      SAMPLE_MERCHANT_LOGO,
      SAMPLE_BUSINESS_LOGO,
      cfTransformUrl(expectedPath, 400),
      `http://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `HTTPS://CDN.RATE.VN/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://@cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://:@cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://user:pass@cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://cdn.rate.vn:/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://cdn.rate.vn:0443/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://cdn.rate.vn:8443/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://cdn\uFF0Erate\uFF0Evn/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://sub.cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://cdn.rate.vn./products/cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}?n=1`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}?`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}#frag`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}#`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH.slice(0, 63)}`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH.toUpperCase()}`,
      `https://cdn.rate.vn/products/CDN.TGDD.VN/${SAMPLE_HASH}`,
      `https://cdn.rate.vn/products/localhost/${SAMPLE_HASH}`,
      `https://cdn.rate.vn/products/cdn..tgdd.vn/${SAMPLE_HASH}`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/../${SAMPLE_HASH}`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/%2e%2e/${SAMPLE_HASH}`,
      `https://cdn.rate.vn/products//cdn.tgdd.vn/${SAMPLE_HASH}`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}/`,
      `https://cdn.rate.vn/products/https://evil.example/${SAMPLE_HASH}`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn\\${SAMPLE_HASH}`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}%20`,
      `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}\n`,
    ];
    for (const url of ineligibleUrls) {
      assert.equal(
        sizedStoreImageUrl(url, 400),
        url,
        `sizedStoreImageUrl must leave ineligible URL untouched: ${url}`
      );
      assert.equal(
        storeImageSrcSet(url, { intrinsicWidth: 1000 }),
        null,
        `storeImageSrcSet must return null for ineligible URL: ${url}`
      );
    }

    const loneSurrogateUrl = `https://cdn.rate.vn/products/cdn.tgdd.vn/${SAMPLE_HASH}\uD800`;
    assert.equal(
      sizedStoreImageUrl(loneSurrogateUrl, 400)?.includes('/cdn-cgi/image/'),
      false,
      'lone surrogate URL must never be transformed'
    );
    assert.equal(
      storeImageSrcSet(loneSurrogateUrl, { intrinsicWidth: 1000 }),
      null
    );
  });

  it('returns null from storeImageSrcSet when intrinsicWidth is unknown or below 200 px, and caps presets to intrinsicWidth', () => {
    process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM = '1';
    const productPath = `/products/cdn2.cellphones.com.vn/${SAMPLE_HASH}`;

    // Unknown, invalid, or too-small intrinsicWidth -> null (PR #2119 P2 note).
    assert.equal(storeImageSrcSet(SAMPLE_PRODUCT_URL), null);
    for (const badWidth of [
      undefined,
      null,
      0,
      -600,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      199,
    ]) {
      assert.equal(
        storeImageSrcSet(SAMPLE_PRODUCT_URL, { intrinsicWidth: badWidth }),
        null,
        `expected null for intrinsicWidth=${String(badWidth)}`
      );
    }

    assert.equal(
      storeImageSrcSet(SAMPLE_PRODUCT_URL, { intrinsicWidth: 200 }),
      `${cfTransformUrl(productPath, 200)} 200w`
    );
    assert.equal(
      storeImageSrcSet(SAMPLE_PRODUCT_URL, { intrinsicWidth: 599 }),
      [200, 400].map((w) => `${cfTransformUrl(productPath, w)} ${w}w`).join(', ')
    );
    assert.equal(
      storeImageSrcSet(SAMPLE_PRODUCT_URL, { intrinsicWidth: 600 }),
      [200, 400, 600]
        .map((w) => `${cfTransformUrl(productPath, w)} ${w}w`)
        .join(', ')
    );
    assert.equal(
      storeImageSrcSet(SAMPLE_PRODUCT_URL, { intrinsicWidth: 800 }),
      [200, 400, 600, 800]
        .map((w) => `${cfTransformUrl(productPath, w)} ${w}w`)
        .join(', ')
    );
    assert.equal(
      storeImageSrcSet(SAMPLE_PRODUCT_URL, { intrinsicWidth: 1600 }),
      [200, 400, 600, 800]
        .map((w) => `${cfTransformUrl(productPath, w)} ${w}w`)
        .join(', ')
    );
  });

  it('preserves existing store CDN resizing behavior even when NEXT_PUBLIC_CF_IMAGE_TRANSFORM=1', () => {
    process.env.NEXT_PUBLIC_CF_IMAGE_TRANSFORM = '1';
    assert.equal(
      sizedStoreImageUrl('https://cdn2.fptshop.com.vn/unsafe/a.png', 128),
      'https://cdn2.fptshop.com.vn/unsafe/128x0/filters:format(webp)/a.png'
    );
    assert.equal(
      storeImageSrcSet('https://cdn2.fptshop.com.vn/unsafe/a.png'),
      [200, 400, 600, 800]
        .map(
          (w) =>
            `https://cdn2.fptshop.com.vn/unsafe/${w}x0/filters:format(webp)/a.png ${w}w`
        )
        .join(', ')
    );
    assert.equal(
      storeImageSrcSet(
        'https://cdn2.cellphones.com.vn/200x/media/catalog/product/x.png'
      ),
      [200, 400, 600]
        .map(
          (w) =>
            `https://cdn2.cellphones.com.vn/${w}x/media/catalog/product/x.png ${w}w`
        )
        .join(', ')
    );
    assert.equal(
      sizedStoreImageUrl(
        'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7',
        280
      ),
      'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7_tn'
    );
    assert.equal(
      sizedStoreImageUrl(
        'https://salt.tikicdn.com/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg',
        128
      ),
      'https://salt.tikicdn.com/cache/200x200/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg'
    );
    assert.equal(
      sizedStoreImageUrl(
        'https://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png',
        128
      ),
      'https://hp.widen.net/content/mvxymilc3s/webp/mvxymilc3s.webp?w=128'
    );
  });
});

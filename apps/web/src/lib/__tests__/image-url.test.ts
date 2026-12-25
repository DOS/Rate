import assert from 'node:assert/strict';
import {
  firstImageUrl,
  isImageUrl,
  productImageUrl,
  resolveProductImageUrl,
  sizedStoreImageUrl,
  storeImageSrcSet,
  usableImageUrls,
} from '../rate-domain-core';

function main() {
  console.warn('🧪 Image URL suite');

  // Store CDN thumbnails at the shown size (DOS/Rate#1328).
  assert.equal(
    sizedStoreImageUrl('https://cdn2.fptshop.com.vn/unsafe/a_b_1.png', 128),
    'https://cdn2.fptshop.com.vn/unsafe/128x0/filters:format(webp)/a_b_1.png'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://cdn2.fptshop.com.vn/unsafe/800x0/filters:quality(90)/a.png',
      128
    ),
    'https://cdn2.fptshop.com.vn/unsafe/128x0/filters:format(webp)/a.png',
    'an existing size and filter are replaced, not stacked'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://cdn2.fptshop.com.vn/unsafe/800x/uploads/a.png',
      128
    ),
    'https://cdn2.fptshop.com.vn/unsafe/128x0/filters:format(webp)/uploads/a.png',
    'a width-only size is replaced and a folder path is kept'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://cdn2.cellphones.com.vn/200x/media/catalog/product/i/p/x.png',
      128
    ),
    'https://cdn2.cellphones.com.vn/128x/media/catalog/product/i/p/x.png'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://cdn2.cellphones.com.vn/media/catalog/product/x.png',
      128
    ),
    'https://cdn2.cellphones.com.vn/128x/media/catalog/product/x.png'
  );
  // The full-size path since the CDN moved its files (DOS/Rate#3163) is sized like the old one.
  assert.equal(
    sizedStoreImageUrl(
      'https://cdn2.cellphones.com.vn/x/media/catalog/product/1/_/x.png',
      128
    ),
    'https://cdn2.cellphones.com.vn/128x/media/catalog/product/1/_/x.png'
  );
  assert.equal(
    storeImageSrcSet(
      'https://cdn2.cellphones.com.vn/x/media/catalog/product/1/_/x.png'
    )?.includes('/400x/media/catalog/product/1/_/x.png'),
    true,
    'the hero srcSet is built for the new path too'
  );
  // The og:image spelling is dead and is not sized into another dead URL.
  assert.equal(
    sizedStoreImageUrl(
      'https://cdn2.cellphones.com.vn/x/media//g/r/x.png',
      128
    ),
    'https://cdn2.cellphones.com.vn/x/media//g/r/x.png'
  );
  // CellphoneS imgproxy `/insecure/rs:fill:.../plain/https://cellphones.com.vn/media/...` (DOS/Rate#4862, #4885).
  assert.equal(
    sizedStoreImageUrl(
      'https://cdn2.cellphones.com.vn/insecure/rs:fill:1028:1028/enlarge:1/q:100/plain/https://cellphones.com.vn/media/catalog/product/r/e/redmi-note-15-series-1_3.jpg',
      280
    ),
    'https://cdn2.cellphones.com.vn/280x/media/catalog/product/r/e/redmi-note-15-series-1_3.jpg'
  );
  // Composition-preserving imgproxy transforms keep resizing cleanly (DOS/Rate#4885).
  for (const safeCellphonesImgproxy of [
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:358:358/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill-down:358:358/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fit:600:200/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fit:358:358/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:0:358/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:358:0/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:358/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:358:358:1:0/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:auto:358:358/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:auto:0:358/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:auto:358:0/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/plain/https://cellphones.com.vn/media/catalog/product/a.png',
  ]) {
    assert.equal(
      sizedStoreImageUrl(safeCellphonesImgproxy, 200),
      'https://cdn2.cellphones.com.vn/200x/media/catalog/product/a.png',
      `composition-preserving imgproxy URL is resized: ${safeCellphonesImgproxy}`
    );
    assert.equal(
      storeImageSrcSet(safeCellphonesImgproxy),
      [200, 400, 600]
        .map(
          (w) =>
            `https://cdn2.cellphones.com.vn/${w}x/media/catalog/product/a.png ${w}w`
        )
        .join(', '),
      `composition-preserving imgproxy URL emits srcSet: ${safeCellphonesImgproxy}`
    );
  }
  // Crop-changing or composition-altering imgproxy transforms stay untouched in both sizedStoreImageUrl and storeImageSrcSet (DOS/Rate#4885).
  for (const unsafeCellphonesImgproxy of [
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:600:200/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill-down:600:200/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:auto:600:200/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:force:358:358/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:force:600:200/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:358:358:1:1/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:358:358/c:300:200/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:358:358/g:no/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/crop:400:400/plain/https://cellphones.com.vn/media/catalog/product/a.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:1028:1028/plain/https://cellphones.com.vn/media//bad/x.png',
    'https://cdn2.cellphones.com.vn/insecure/rs:fill:1028:1028/plain/https://cellphones.com.vn/media/catalog/product/a.jpg@webp',
  ]) {
    assert.equal(
      sizedStoreImageUrl(unsafeCellphonesImgproxy, 128),
      unsafeCellphonesImgproxy,
      `crop-changing or unsupported imgproxy URL stays untouched: ${unsafeCellphonesImgproxy}`
    );
    assert.equal(
      storeImageSrcSet(unsafeCellphonesImgproxy),
      null,
      `crop-changing or unsupported imgproxy URL omits srcSet: ${unsafeCellphonesImgproxy}`
    );
  }
  // FPT Shop filters that alter the image (rotate, fill...) stay untouched in sizedStoreImageUrl too.
  for (const unsafeFptFilter of [
    'https://cdn2.fptshop.com.vn/unsafe/800x800/filters:rotate(90)/a.png',
    'https://cdn2.fptshop.com.vn/unsafe/filters:quality(90):fill(white)/a.png',
  ]) {
    assert.equal(
      sizedStoreImageUrl(unsafeFptFilter, 128),
      unsafeFptFilter,
      unsafeFptFilter
    );
  }
  assert.equal(
    storeImageSrcSet(
      'https://cdn2.cellphones.com.vn/insecure/rs:fill:1028:1028/enlarge:1/q:100/plain/https://cellphones.com.vn/media/catalog/product/r/e/redmi-note-15-series-1_3.jpg'
    ),
    [200, 400, 600]
      .map(
        (w) =>
          `https://cdn2.cellphones.com.vn/${w}x/media/catalog/product/r/e/redmi-note-15-series-1_3.jpg ${w}w`
      )
      .join(', ')
  );

  // HP Widen CDN (DOS/Rate#4862).
  assert.equal(
    sizedStoreImageUrl(
      'https://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png',
      128
    ),
    'https://hp.widen.net/content/mvxymilc3s/webp/mvxymilc3s.webp?w=128'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://hp.widen.net/content/ewckkyzor7/jpeg/hero-shot.JPG',
      280
    ),
    'https://hp.widen.net/content/ewckkyzor7/webp/ewckkyzor7.webp?w=280'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://hp.widen.net/content/mvxymilc3s/webp/mvxymilc3s.webp?w=192',
      128
    ),
    'https://hp.widen.net/content/mvxymilc3s/webp/mvxymilc3s.webp?w=128',
    'HP Widen rewrite is idempotent and replaces existing w param'
  );
  assert.equal(
    storeImageSrcSet(
      'https://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png'
    ),
    [200, 400, 600, 800]
      .map(
        (w) =>
          `https://hp.widen.net/content/mvxymilc3s/webp/mvxymilc3s.webp?w=${w} ${w}w`
      )
      .join(', ')
  );
  for (const widenUntouched of [
    'https://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png?crop=true&h=200',
    'https://hp.widen.net/content/mvxymilc3s/pdf/mvxymilc3s.pdf',
    'http://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png',
    'https://user:pass@hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png',
    'https://hp.widen.net:8443/content/mvxymilc3s/png/mvxymilc3s.png',
  ]) {
    assert.equal(
      sizedStoreImageUrl(widenUntouched, 128),
      widenUntouched,
      widenUntouched
    );
    assert.equal(storeImageSrcSet(widenUntouched), null, widenUntouched);
  }

  // Shopee CDN (`down-vn.img.susercontent.com`, DOS/Rate#4862).
  assert.equal(
    sizedStoreImageUrl(
      'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7',
      280
    ),
    'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7_tn'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7_tn',
      128
    ),
    'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7_tn',
    'Shopee _tn is never double-appended'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7_TN',
      128
    ),
    'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7_TN',
    'Shopee uppercase _TN is never double-appended'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7',
      600
    ),
    'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7',
    'Shopee hero-sized requests (> 360px) are not shrunk to _tn'
  );
  for (const shopeeUntouched of [
    'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7.jpg',
    'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7@resize_w450_nl.webp',
    'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7?sig=abc',
    'http://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7',
    'https://user:pass@down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7',
    'https://down-vn.img.susercontent.com:8443/file/vn-11134207-81ztc-mthtt2twi70ic7',
  ]) {
    assert.equal(
      sizedStoreImageUrl(shopeeUntouched, 128),
      shopeeUntouched,
      shopeeUntouched
    );
  }
  assert.equal(
    storeImageSrcSet(
      'https://down-vn.img.susercontent.com/file/vn-11134207-81ztc-mthtt2twi70ic7'
    ),
    null,
    'Shopee single-size _tn must never emit a multi-width hero srcSet'
  );

  // Tiki CDN (`salt.tikicdn.com`, DOS/Rate#4862).
  assert.equal(
    sizedStoreImageUrl(
      'https://salt.tikicdn.com/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg',
      128
    ),
    'https://salt.tikicdn.com/cache/200x200/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://salt.tikicdn.com/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg',
      280
    ),
    'https://salt.tikicdn.com/cache/280x280/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://salt.tikicdn.com/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg',
      360
    ),
    'https://salt.tikicdn.com/cache/400x400/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://salt.tikicdn.com/media/catalog/product/product/c9/04/65/611eeeda7e21dcee03f89081d7c3f2f1.jpg',
      128
    ),
    'https://salt.tikicdn.com/cache/200x200/media/catalog/product/product/c9/04/65/611eeeda7e21dcee03f89081d7c3f2f1.jpg'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://salt.tikicdn.com/cache/280x280/ts/product/77/b3/0d/f1b88eb4fa8f028bf0afcfae71fd5911.jpg',
      128
    ),
    'https://salt.tikicdn.com/cache/200x200/ts/product/77/b3/0d/f1b88eb4fa8f028bf0afcfae71fd5911.jpg',
    'existing Tiki cache prefix is replaced, never stacked'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://salt.tikicdn.com/cache/w280/ts/product/77/b3/0d/f1b88eb4fa8f028bf0afcfae71fd5911.jpg',
      280
    ),
    'https://salt.tikicdn.com/cache/280x280/ts/product/77/b3/0d/f1b88eb4fa8f028bf0afcfae71fd5911.jpg'
  );
  assert.equal(
    sizedStoreImageUrl(
      'https://salt.tikicdn.com/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg',
      600
    ),
    'https://salt.tikicdn.com/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg',
    'Tiki widths > 400 stay unchanged'
  );
  for (const tikiUntouched of [
    'https://salt.tikicdn.com/cache/w220/ts/seller/avatar.webp',
    'https://salt.tikicdn.com/ts/review/3.jpg',
    'https://salt.tikicdn.com/ts/product//bad/a.jpg',
    'http://salt.tikicdn.com/ts/product/a/b.jpg',
    'https://user:pass@salt.tikicdn.com/ts/product/a/b.jpg',
    'https://salt.tikicdn.com:8443/ts/product/a/b.jpg',
  ]) {
    assert.equal(
      sizedStoreImageUrl(tikiUntouched, 128),
      tikiUntouched,
      tikiUntouched
    );
  }
  assert.equal(
    storeImageSrcSet(
      'https://salt.tikicdn.com/ts/product/a1/98/58/d13f02a8657f61d06842981225bb0f33.jpg'
    ),
    null,
    'Tiki fixed cache buckets must not emit a hero srcSet'
  );
  for (const other of [
    'https://cdn.tgdd.vn/a.jpg',
    '/img/devices/apple-iphone-16-128gb.jpg',
    'http://cdn2.fptshop.com.vn/unsafe/a.png',
    'https://cdn2.fptshop.com.vn/other/a.png',
    // Thumbor options this rewrite does not model stay untouched.
    'https://cdn2.fptshop.com.vn/unsafe/fit-in/800x800/a.png',
    'https://cdn2.fptshop.com.vn/unsafe/full-fit-in/800x800/a.png',
    'https://cdn2.fptshop.com.vn/unsafe/smart/a.png',
    'https://cdn2.fptshop.com.vn/unsafe/trim/800x0/a.png',
    'https://cdn2.fptshop.com.vn/unsafe/10x10:300x300/800x0/a.png',
    'https://cdn2.fptshop.com.vn/unsafe/800x800/smart/a.png',
    'https://cdn2.fptshop.com.vn/unsafe/800x0/left/top/a.png',
  ]) {
    assert.equal(sizedStoreImageUrl(other, 128), other, other);
  }
  assert.equal(sizedStoreImageUrl(null, 128), null);
  assert.equal(
    sizedStoreImageUrl('https://cdn2.fptshop.com.vn/unsafe/a.png', 5),
    'https://cdn2.fptshop.com.vn/unsafe/32x0/filters:format(webp)/a.png',
    'the width is kept within 32-1024'
  );

  // The product hero's srcSet of a store CDN image (DOS/Rate#1417).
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
      .join(', '),
    'CellphoneS stops at 600 (it never enlarges); a sized URL gets every width'
  );
  assert.equal(
    storeImageSrcSet(
      'https://cdn2.fptshop.com.vn/unsafe/800x0/filters:format(webp)/a.png'
    ),
    [200, 400, 600, 800]
      .map(
        (w) =>
          `https://cdn2.fptshop.com.vn/unsafe/${w}x0/filters:format(webp)/a.png ${w}w`
      )
      .join(', ')
  );
  for (const other of [
    'https://cdn.tgdd.vn/a.jpg',
    '/img/devices/apple-iphone-16-128gb.jpg',
    'https://cdn2.fptshop.com.vn/unsafe/fit-in/800x800/a.png',
    'http://cdn2.fptshop.com.vn/unsafe/a.png',
    'https://cdn2.cellphones.com.vn/catalog/x.png',
    // A filter that changes the picture would be lost in the resize.
    'https://cdn2.fptshop.com.vn/unsafe/800x800/filters:rotate(90)/a.png',
    'https://cdn2.fptshop.com.vn/unsafe/filters:quality(90):fill(white)/a.png',
    'not a url',
    '',
    null,
    undefined,
  ]) {
    assert.equal(storeImageSrcSet(other), null, String(other));
  }

  assert.equal(isImageUrl('https://cdn.tgdd.vn/a.jpg'), true);
  assert.equal(isImageUrl('http://example.com/a.png'), true);
  assert.equal(isImageUrl('//cf.shopee.vn/file/abc'), true);
  assert.equal(isImageUrl('/img/devices/iphone.jpg'), true);
  assert.equal(isImageUrl('[object Object]'), false);
  assert.equal(isImageUrl(''), false);
  assert.equal(isImageUrl('abc.jpg'), false);
  assert.equal(isImageUrl({ url: 'https://x/a.jpg' }), false);
  assert.equal(isImageUrl(null), false);

  // TGDD rows store "[object Object]" before their real URLs.
  assert.equal(
    firstImageUrl([
      '[object Object]',
      '[object Object]',
      'https://cdn.tgdd.vn/a.jpg',
    ]),
    'https://cdn.tgdd.vn/a.jpg'
  );
  assert.equal(
    firstImageUrl(['https://a/1.jpg', 'https://a/2.jpg']),
    'https://a/1.jpg'
  );
  assert.equal(firstImageUrl(['[object Object]']), null);
  assert.equal(firstImageUrl([]), null);
  assert.equal(firstImageUrl(null), null);
  assert.equal(firstImageUrl(undefined), null);

  // A protocol-relative or absolute URL needs a host.
  assert.equal(isImageUrl('//'), false);
  assert.equal(isImageUrl('/'), false);
  assert.equal(isImageUrl('https://'), false);
  assert.equal(firstImageUrl(['//', '/img/good.jpg']), '/img/good.jpg');

  // A junk thumbnail gives way to the first usable stored image.
  assert.equal(
    productImageUrl({
      thumbnail: '[object Object]',
      images: ['[object Object]', 'https://a/1.jpg'],
    }),
    'https://a/1.jpg'
  );
  assert.equal(
    productImageUrl({ thumbnail: '/t.jpg', images: ['https://a/1.jpg'] }),
    '/t.jpg'
  );
  assert.equal(productImageUrl({ thumbnail: null, images: null }), null);

  // Surrounding whitespace is trimmed rather than rejected.
  assert.equal(isImageUrl('  https://a/1.jpg\n'), true);
  assert.equal(firstImageUrl([' https://a/1.jpg ']), 'https://a/1.jpg');
  assert.deepEqual(
    usableImageUrls(['[object Object]', 'https://a/1.jpg', '', '/b.png']),
    ['https://a/1.jpg', '/b.png']
  );

  // A junk thumbnail or fallback gives way to the stored images.
  assert.equal(
    resolveProductImageUrl({
      slug: 'e2e-not-local',
      thumbnail: '[object Object]',
      images: ['[object Object]', 'https://a/1.jpg'],
    }),
    'https://a/1.jpg'
  );
  assert.equal(
    resolveProductImageUrl('e2e-not-local', '[object Object]'),
    null
  );

  console.warn('✅ Image URL suite passed');
}

main();

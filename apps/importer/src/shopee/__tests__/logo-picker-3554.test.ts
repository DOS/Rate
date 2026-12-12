/**
 * DOS/Rate#3554: the logo picker takes the logo an official site declares, in a fixed order, and
 * rejects pixels, placeholders, banners and anything an aggregator serves.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MIN_SHORT_SIDE,
  OG_MAX_SIDE,
  brandTokensOf,
  extractLogoCandidates,
  isAggregatorHost,
  judgeLogo,
  pickLogo,
  pickPinnedLogo,
  registrableHost,
  sniffImage,
  type FetchedImage,
} from '../logo-picker.js';

function pad(bytes: number[], to = 600): Uint8Array {
  const out = new Uint8Array(Math.max(to, bytes.length));
  out.set(bytes);
  return out;
}
function png(w: number, h: number, size = 600): Uint8Array {
  const b = new Array(24).fill(0);
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].forEach((v, i) => (b[i] = v));
  [w, h].forEach((v, i) => {
    b[16 + i * 4] = (v >>> 24) & 255;
    b[17 + i * 4] = (v >>> 16) & 255;
    b[18 + i * 4] = (v >>> 8) & 255;
    b[19 + i * 4] = v & 255;
  });
  return pad(b, size);
}
function jpeg(w: number, h: number): Uint8Array {
  return pad([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0]);
}
function gif(w: number, h: number): Uint8Array {
  return pad([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, w & 255, w >> 8, h & 255, h >> 8]);
}
function webpX(w: number, h: number): Uint8Array {
  const b = new Array(30).fill(0);
  'RIFF'.split('').forEach((c, i) => (b[i] = c.charCodeAt(0)));
  'WEBPVP8X'.split('').forEach((c, i) => (b[8 + i] = c.charCodeAt(0)));
  [w - 1, h - 1].forEach((v, i) => {
    b[24 + i * 3] = v & 255;
    b[25 + i * 3] = (v >> 8) & 255;
    b[26 + i * 3] = (v >> 16) & 255;
  });
  return pad(b);
}
function ico(...sizes: number[]): Uint8Array {
  const b = new Array(6 + sizes.length * 16).fill(0);
  b[2] = 1;
  b[4] = sizes.length;
  sizes.forEach((s, i) => {
    b[6 + i * 16] = s === 256 ? 0 : s;
    b[7 + i * 16] = s === 256 ? 0 : s;
  });
  return pad(b);
}
const svg = (inner = '', attrs = 'viewBox="0 0 200 60"'): Uint8Array =>
  new TextEncoder().encode(
    `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${inner}</svg>`
  );

const image = (url: string, bytes: Uint8Array): FetchedImage => ({
  url,
  contentType: 'image/png',
  bytes,
});

test('#3554 sniff: size from PNG, JPEG, GIF, WebP, ICO and SVG headers', () => {
  assert.deepEqual(sniffImage(png(512, 128)), { format: 'png', width: 512, height: 128 });
  assert.deepEqual(sniffImage(jpeg(300, 200)), { format: 'jpeg', width: 300, height: 200 });
  assert.deepEqual(sniffImage(gif(120, 120)), { format: 'gif', width: 120, height: 120 });
  assert.deepEqual(sniffImage(webpX(256, 256)), { format: 'webp', width: 256, height: 256 });
  assert.deepEqual(sniffImage(ico(16, 32, 256)), { format: 'ico', width: 256, height: 256 });
  assert.deepEqual(sniffImage(svg()), { format: 'svg', width: 200, height: 60 });
  assert.equal(sniffImage(new TextEncoder().encode('<html><body>404</body></html>')), null);
});

test('#3554 judge: rejects a 1x1 pixel, a spacer file, a small icon and a placeholder', () => {
  assert.deepEqual(judgeLogo(image('https://a.vn/p.png', png(1, 1)), 'jsonld'), {
    ok: false,
    reason: 'placeholder',
  });
  assert.deepEqual(judgeLogo(image('https://a.vn/p.png', png(200, 200, 120)), 'jsonld'), {
    ok: false,
    reason: 'tiny-file',
  });
  assert.deepEqual(judgeLogo(image('https://a.vn/fav.png', png(32, 32)), 'icon'), {
    ok: false,
    reason: 'too-small',
  });
  assert.deepEqual(judgeLogo(image('https://a.vn/img/no-image.png', png(300, 300)), 'jsonld'), {
    ok: false,
    reason: 'placeholder',
  });
  assert.deepEqual(
    judgeLogo(image('https://a.vn/h.html', new TextEncoder().encode('<html>')), 'icon'),
    {
      ok: false,
      reason: 'not-an-image',
    }
  );
});

test('#3554 judge: minimum size is the short side, a strip is too wide, a vector has no size', () => {
  assert.equal(judgeLogo(image('https://a.vn/l.png', png(MIN_SHORT_SIDE, 400)), 'jsonld').ok, true);
  assert.equal(
    judgeLogo(image('https://a.vn/l.png', png(MIN_SHORT_SIDE - 1, 200)), 'jsonld').ok,
    false
  );
  assert.deepEqual(judgeLogo(image('https://a.vn/l.png', png(1000, 120)), 'jsonld'), {
    ok: false,
    reason: 'too-wide',
  });
  assert.equal(judgeLogo(image('https://a.vn/l.svg', svg('', '')), 'jsonld').ok, true);
});

test('#3554 judge: an unsafe SVG (script, event handler, foreignObject) is refused', () => {
  assert.deepEqual(
    judgeLogo(image('https://a.vn/x.svg', svg('<script>alert(1)</script>')), 'jsonld'),
    {
      ok: false,
      reason: 'unsafe-svg',
    }
  );
  assert.deepEqual(judgeLogo(image('https://a.vn/x.svg', svg('<rect onload="x()"/>')), 'jsonld'), {
    ok: false,
    reason: 'unsafe-svg',
  });
});

test('#3554 judge: an og:image is a logo only when it is near square or its name says logo', () => {
  assert.deepEqual(judgeLogo(image('https://a.vn/share/banner.jpg', jpeg(1200, 630)), 'og-image'), {
    ok: false,
    reason: 'not-a-logo',
  });
  assert.equal(
    judgeLogo(image('https://a.vn/share/logo-wide.png', png(560, 140)), 'og-image').ok,
    true,
    'a small wordmark strip whose name says logo is a logo'
  );
  // 1200x630 is the share-card size: a logo placed on a banner is no logo, whatever the name says.
  assert.deepEqual(
    judgeLogo(image('https://a.vn/share/logo-share.jpg', jpeg(1200, 630)), 'og-image'),
    {
      ok: false,
      reason: 'not-a-logo',
    }
  );
  assert.equal(
    judgeLogo(image('https://a.vn/share/brand.png', png(512, 512)), 'og-image').ok,
    true
  );
});

test('#3554 candidates: JSON-LD logo, itemprop, header logo, og:image, apple-touch, icons, in that order', () => {
  const html = `<html><head>
    <link rel="icon" sizes="32x32" href="/f32.png">
    <link rel="icon" sizes="192x192" href="/f192.png">
    <link rel="apple-touch-icon" sizes="180x180" href="/apple.png">
    <meta property="og:image" content="/share/og.png">
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","logo":{"@type":"ImageObject","url":"https://cdn.acb.com.vn/logo.svg"}}</script>
    <meta itemprop="logo" content="/itemprop.png">
    </head><body>
    <a class="navbar-logo" href="/"><img src="/img/header-logo.png" alt="ACB"></a>
    <img class="partner-logo" src="/img/partner-logo.png">
    </body></html>`;
  const c = extractLogoCandidates(html, 'https://acb.com.vn/');
  assert.deepEqual(
    c.map(x => [x.source, x.url]),
    [
      ['jsonld', 'https://cdn.acb.com.vn/logo.svg'],
      ['itemprop', 'https://acb.com.vn/itemprop.png'],
      ['page-logo', 'https://acb.com.vn/img/header-logo.png'],
      ['og-image', 'https://acb.com.vn/share/og.png'],
      ['apple-touch-icon', 'https://acb.com.vn/apple.png'],
      ['icon', 'https://acb.com.vn/f192.png'],
      ['icon', 'https://acb.com.vn/f32.png'],
    ]
  );
});

test('#3554 candidates: JSON-LD @graph, a string logo, data: and javascript: URLs, a broken block', () => {
  const html = `<script type="application/ld+json">{ broken</script>
    <script type="application/ld+json">{"@graph":[{"@type":"WebSite"},{"@type":"Organization","logo":"/media/logo.png"}]}</script>
    <script type="application/ld+json">{"logo":"data:image/png;base64,AAAA"}</script>
    <link rel="icon" href="javascript:alert(1)">`;
  const c = extractLogoCandidates(html, 'https://www.vnpt.vn/trang-chu');
  assert.equal(c[0]!.url, 'https://www.vnpt.vn/media/logo.png');
  assert.ok(c.every(x => !/^(?:data|javascript):/.test(x.url)));
});

test('#3554 candidates: a partner or footer logo is not the site logo', () => {
  const html = `<img class="footer-logo" src="/a.png"><img alt="Partner logo" src="/b.png">
    <img src="/media/customer-logos.png">`;
  const c = extractLogoCandidates(html, 'https://x.vn/');
  assert.deepEqual(
    c.map(x => x.source),
    []
  );
});

test('#3554 pick: the first candidate that passes wins, the ones before it are reported', async () => {
  const html = `<script type="application/ld+json">{"logo":"/tiny.png"}</script>
    <link rel="apple-touch-icon" href="/apple.png"><link rel="icon" sizes="256x256" href="/big.png">`;
  const files = new Map<string, Uint8Array>([
    ['https://bank.vn/tiny.png', png(16, 16)],
    ['https://bank.vn/apple.png', png(180, 180)],
    ['https://bank.vn/big.png', png(256, 256)],
  ]);
  const fetched: string[] = [];
  const result = await pickLogo(
    extractLogoCandidates(html, 'https://bank.vn/'),
    'https://www.bank.vn',
    {
      fetchImage: async url => {
        fetched.push(url);
        const bytes = files.get(url);
        return bytes ? image(url, bytes) : null;
      },
    }
  );
  assert.equal(result.logo?.url, 'https://bank.vn/apple.png');
  assert.equal(result.logo?.source, 'apple-touch-icon');
  assert.equal(result.logo?.sameSite, true);
  assert.deepEqual(
    result.rejected.map(r => r.reason),
    ['too-small']
  );
  // Nothing after the winner is fetched.
  assert.deepEqual(fetched, ['https://bank.vn/tiny.png', 'https://bank.vn/apple.png']);
});

test('#3554 pick: no candidate passes -> no logo and every reason', async () => {
  const html = `<link rel="icon" href="/f.ico"><meta property="og:image" content="/banner.jpg">`;
  const result = await pickLogo(extractLogoCandidates(html, 'https://x.vn/'), 'https://x.vn', {
    fetchImage: async url =>
      url.endsWith('f.ico')
        ? image(url, ico(16, 32))
        : url.endsWith('banner.jpg')
          ? image(url, jpeg(1200, 630))
          : null,
  });
  assert.equal(result.logo, null);
  assert.deepEqual(
    result.rejected.map(r => r.reason),
    ['not-a-logo', 'too-small']
  );
});

test('#3554 pick: a logo aggregator is never fetched, even when the page links it', async () => {
  const html = `<script type="application/ld+json">{"logo":"https://logo.clearbit.com/acb.com.vn"}</script>
    <a href="/"><img class="logo" src="https://www.seeklogo.com/acb.png"></a>`;
  let fetches = 0;
  const result = await pickLogo(
    extractLogoCandidates(html, 'https://acb.com.vn/'),
    'https://acb.com.vn',
    {
      fetchImage: async url => {
        fetches += 1;
        return url.includes('apple-touch-icon') ? null : image(url, png(300, 300));
      },
    }
  );
  assert.equal(result.logo, null);
  assert.equal(fetches, 0, 'an aggregator URL is never fetched');
  assert.deepEqual(
    result.rejected.map(r => r.reason),
    ['aggregator', 'aggregator']
  );
});

test('#3554 pick: a redirect that ends on an aggregator is refused; a declared CDN is off-site but accepted', async () => {
  const redirected = await pickLogo(
    [{ url: 'https://acb.com.vn/logo.png', source: 'jsonld', sizeHint: 0 }],
    'https://acb.com.vn',
    { fetchImage: async () => image('https://logo.clearbit.com/acb.png', png(300, 300)) }
  );
  assert.equal(redirected.logo, null);
  assert.equal(redirected.rejected[0]!.reason, 'aggregator');
  const cdn = await pickLogo(
    [{ url: 'https://d1.cloudfront.net/logo.png', source: 'jsonld', sizeHint: 0 }],
    'https://acb.com.vn',
    { fetchImage: async url => image(url, png(300, 300)) }
  );
  assert.equal(cdn.logo?.sameSite, false);
});

test('#3554 hosts: registrable domain and aggregator list', () => {
  assert.equal(registrableHost('www.vietcombank.com.vn'), 'vietcombank.com.vn');
  assert.equal(registrableHost('vnpt.vn'), 'vnpt.vn');
  assert.equal(registrableHost('static.cdn.pavietnam.vn'), 'pavietnam.vn');
  assert.equal(isAggregatorHost('cdn.brandfetch.io'), true);
  assert.equal(isAggregatorHost('upload.wikimedia.org'), true);
  assert.equal(isAggregatorHost('www.acb.com.vn'), false);
});

test('#3554 a 100k-character page with no tags is read in under a second', () => {
  const started = Date.now();
  extractLogoCandidates('<img ' + 'a '.repeat(50_000) + '>', 'https://x.vn/');
  extractLogoCandidates(
    '<script type="application/ld+json">' + ' '.repeat(100_000),
    'https://x.vn/'
  );
  assert.ok(Date.now() - started < 1000);
});

test('#3554 candidates: an AI assistant, a payment scheme, an app, an award and a white variant are not the site logo', () => {
  const html = `<img class="ai-logo" src="/vpb_ai_logo.png"><img alt="logo VNPAY" src="/logo-vnpay.png">
    <img class="logo" src="/myvib-1-logo.webp"><img class="logo" src="/logo-2026-top-10-award.png">
    <img class="logo" src="/logo-white.png"><img class="logo" src="/TRANG-logo.png">`;
  const c = extractLogoCandidates(html, 'https://bank.vn/', ['bank']);
  assert.deepEqual(
    c.map(x => x.source),
    []
  );
});

test('#3554 candidates: the logo in a link to the home page, and with the name, comes first', () => {
  const html = `<div><img class="logo" src="/media/logo-sponsor-x.png"></div>
    <a href="/about"><img class="logo" src="/media/logo-about.png"></a>
    <a href="https://bank.vn/"><img class="site-logo" src="/media/logo.svg" alt="Bank"></a>`;
  const c = extractLogoCandidates(html, 'https://bank.vn/vi/', ['bank']);
  assert.equal(c[0]!.source, 'page-logo');
  assert.equal(c[0]!.url, 'https://bank.vn/media/logo.svg');
});

test('#3554 judge: an og:image needs the word logo, or the name of the organization on a near-square picture', () => {
  const tokens = ['techcombank'];
  assert.deepEqual(
    judgeLogo(
      image('https://a.vn/uploads/box-center-image.png', png(280, 290)),
      'og-image',
      tokens
    ),
    { ok: false, reason: 'not-a-logo' }
  );
  assert.deepEqual(
    judgeLogo(
      image('https://a.vn/media/hbGzBOmzmMK4pEoLN.jpg', jpeg(400, 430)),
      'og-image',
      tokens
    ),
    { ok: false, reason: 'not-a-logo' }
  );
  assert.equal(
    judgeLogo(
      image('https://a.vn/seo/techcombank-default-thumbnail.jpg', jpeg(400, 400)),
      'og-image',
      tokens
    ).ok,
    true
  );
  assert.deepEqual(
    judgeLogo(image('https://a.vn/seo/techcombank-hero.jpg', jpeg(1200, 630)), 'og-image', tokens),
    { ok: false, reason: 'not-a-logo' }
  );
});

test('#3554 brand tokens: the words of a name that a logo file would carry', () => {
  assert.ok(brandTokensOf('Techcombank', 'Techcombank', 'techcombank').includes('techcombank'));
  const t = brandTokensOf('Cake by VPBank', 'VPBank');
  assert.ok(t.includes('vpbank') && !t.includes('viet'));
  assert.ok(!brandTokensOf('Tập đoàn Ecopark').includes('tap'));
});

test("#3554 candidates: a logo that is neither in the home link nor carries the name is somebody else's", () => {
  const html = `<img class="logo" src="/media/logo+bhtg.jpg"><div><img class="logo" src="/media/logo-bidv.png"></div>`;
  const c = extractLogoCandidates(html, 'https://bank.vn/', ['bidv']);
  assert.deepEqual(
    c.map(x => x.url),
    ['https://bank.vn/media/logo-bidv.png']
  );
  assert.deepEqual(
    extractLogoCandidates(
      `<a href="/"><img class="logo" src="/img/logo_chung_chi_2018.png"></a><a href="/"><img class="logo" src="/img/logo-sao-vang-dat-viet.jpg"></a>`,
      'https://x.vn/'
    ).map(x => x.source),
    []
  );
});

test('#3554 judge: a file at the read cap is too large to hotlink', () => {
  const big = new Uint8Array(1_500_000);
  big.set(png(500, 500));
  assert.deepEqual(judgeLogo(image('https://a.vn/l.png', big), 'jsonld'), {
    ok: false,
    reason: 'too-large',
  });
});

test('#3554 candidates: a "#" link or a carousel of group companies is no home link; a compliance badge is no logo', () => {
  const html = `<a href="#" class="group__logo-item"><img class="lazyload" data-src="/media/vsol-logo.png" alt="VSOL"></a>
    <a href="/"><img class="logo" src="/img/pci-dss-compliant-logo-vector-1.png"></a>`;
  const c = extractLogoCandidates(html, 'https://www.coteccons.vn/', ['coteccons']);
  assert.deepEqual(
    c.map(x => x.source),
    []
  );
});

test('#3554 judge: a prolog of many empty comments is read in linear time (no ReDoS)', () => {
  const started = Date.now();
  const hostile = new TextEncoder().encode('<!---->'.repeat(5000) + '<html>');
  assert.deepEqual(judgeLogo(image('https://a.vn/x.svg', hostile), 'jsonld'), {
    ok: false,
    reason: 'not-an-image',
  });
  assert.ok(Date.now() - started < 1000);
  const svg = new TextEncoder().encode(
    '<?xml version="1.0"?><!-- a --><!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect/></svg>'
  );
  assert.equal(judgeLogo(image('https://a.vn/x.svg', svg), 'jsonld').ok, true);
});

test('#3554 judge: a script hidden after padding, or behind a character reference, is still unsafe', () => {
  const pad = ' '.repeat(250_000);
  const late = new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">${pad}<script>alert(1)</script></svg>`
  );
  assert.deepEqual(judgeLogo(image('https://a.vn/a.svg', late), 'jsonld'), {
    ok: false,
    reason: 'unsafe-svg',
  });
  const entity = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><a href="&#106;avascript:alert(1)"><rect/></a></svg>'
  );
  assert.deepEqual(judgeLogo(image('https://a.vn/b.svg', entity), 'jsonld'), {
    ok: false,
    reason: 'unsafe-svg',
  });
});

test('#3554 candidates: thousands of unclosed tags and scripts are scanned in linear time; http becomes https', () => {
  const started = Date.now();
  extractLogoCandidates('<script '.repeat(40_000), 'https://a.vn/', []);
  extractLogoCandidates('<img '.repeat(40_000), 'https://a.vn/', []);
  extractLogoCandidates('<script type="application/ld+json">'.repeat(10_000), 'https://a.vn/', []);
  assert.ok(Date.now() - started < 2000);
  const c = extractLogoCandidates(
    '<link rel="icon" sizes="180x180" href="http://a.vn/i.png">',
    'https://a.vn/',
    []
  );
  assert.equal(c[0]?.url, 'https://a.vn/i.png');
});

test('#3554 hosts: stock and image-hosting sites are never a logo source', () => {
  for (const h of ['haitrieu.com', 'i.imgur.com', 'inkythuatso.com', 'cdnlogo.com', 'logo.dev']) {
    assert.equal(isAggregatorHost(h), true, h);
  }
});

test('#3554 judge: a namespaced script and a scheme broken by whitespace are unsafe', () => {
  for (const body of [
    '<s:script xmlns:s="http://www.w3.org/2000/svg">alert(1)</s:script>',
    '<a href="java&#9;script:alert(1)"><rect/></a>',
  ]) {
    const svg = new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">${body}</svg>`
    );
    assert.deepEqual(judgeLogo(image('https://a.vn/n.svg', svg), 'jsonld'), {
      ok: false,
      reason: 'unsafe-svg',
    });
  }
});

test('#3554 pick: a picture whose redirect ends on plain http is refused', async () => {
  const got = await pickLogo(
    [{ url: 'https://a.vn/logo.png', source: 'jsonld', sizeHint: 0 }],
    'https://a.vn/',
    {
      fetchImage: async () => ({
        url: 'http://a.vn/logo.png',
        contentType: 'image/png',
        bytes: png(300, 300),
      }),
    }
  );
  assert.equal(got.logo, null);
  assert.equal(got.rejected[0]?.reason, 'insecure');
});

test('#3554 candidates: an escaped ampersand is decoded once, not twice', () => {
  const c = extractLogoCandidates(
    '<link rel="icon" sizes="180x180" href="/i.png?a=1&amp;lt;b">',
    'https://a.vn/',
    []
  );
  assert.equal(c[0]?.url, 'https://a.vn/i.png?a=1&lt;b');
});

test('#3665 judge: a big og:image is a banner even when its file name says logo (HDBank seoLogo.png)', () => {
  assert.deepEqual(
    judgeLogo(image('https://hdbank.com.vn/asset/images/seoLogo.png', png(835, 835)), 'og-image', [
      'hdbank',
    ]),
    { ok: false, reason: 'not-a-logo' }
  );
  assert.deepEqual(
    judgeLogo(image('https://a.vn/share/logo-wide.png', png(1200, 300)), 'og-image'),
    { ok: false, reason: 'not-a-logo' }
  );
  // The limit is the long side: 600 passes, 601 does not.
  assert.equal(
    judgeLogo(image('https://a.vn/share/logo.png', png(OG_MAX_SIDE, OG_MAX_SIDE)), 'og-image').ok,
    true
  );
  assert.deepEqual(
    judgeLogo(
      image('https://a.vn/share/logo.png', png(OG_MAX_SIDE + 1, OG_MAX_SIDE + 1)),
      'og-image'
    ),
    { ok: false, reason: 'not-a-logo' }
  );
  // The same big picture is fine from a source that is a logo by nature.
  assert.equal(judgeLogo(image('https://a.vn/img/logo.png', png(835, 835)), 'page-logo').ok, true);
});

test('#3665 pinned: a hand-picked logo is judged for safety, not for size', async () => {
  const small = svg('', '');
  const smallDeclared = new TextEncoder().encode(
    '<svg width="206" height="72" viewBox="0 0 206 72" xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10v10z"/></svg>'
  );
  assert.deepEqual(judgeLogo(image('https://a.vn/l.svg', smallDeclared), 'jsonld'), {
    ok: false,
    reason: 'too-small',
  });
  assert.equal(judgeLogo(image('https://a.vn/l.svg', smallDeclared), 'pinned').ok, true);
  assert.equal(judgeLogo(image('https://a.vn/l.svg', small), 'pinned').ok, true);
  assert.deepEqual(
    judgeLogo(image('https://a.vn/l.svg', svg('<script>alert(1)</script>')), 'pinned'),
    { ok: false, reason: 'unsafe-svg' }
  );
  assert.deepEqual(judgeLogo(image('https://a.vn/img/no-image.png', png(300, 300)), 'pinned'), {
    ok: false,
    reason: 'placeholder',
  });
  const fetched = async (url: string) => image(url, smallDeclared);
  const ok = await pickPinnedLogo('https://a.vn/l.svg', 'https://a.vn/', { fetchImage: fetched });
  assert.equal(ok.logo?.source, 'pinned');
  assert.equal(ok.logo?.sameSite, true);
  const http = await pickPinnedLogo('http://a.vn/l.svg', 'https://a.vn/', {
    fetchImage: async () => image('http://a.vn/l.svg', smallDeclared),
  });
  assert.equal(http.logo, null);
  assert.equal(http.rejected[0]?.reason, 'insecure');
  const agg = await pickPinnedLogo('https://seeklogo.com/x.svg', 'https://a.vn/', {
    fetchImage: fetched,
  });
  assert.equal(agg.logo, null);
  assert.equal(agg.rejected[0]?.reason, 'aggregator');
});

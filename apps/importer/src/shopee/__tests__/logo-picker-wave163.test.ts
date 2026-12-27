/**
 * DOS/Rate#5573 (Wave 163): deterministic hardening tests for logo-picker.
 * Covers fail-closed redirect/candidate URL validation, resilient fetchImage error handling,
 * dense-array/MAX_CANDIDATES/plain-record/throwing-getter guards, trailing-dot and control-char
 * host guards, null-prototype entity decoding & surrogate/control codePoint rejection, bounded
 * JSON-LD traversal, PNG/GIF/BOM/SVG sniffing & unsafe SVG defenses, and empty-token bypass fixes.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_CANDIDATES,
  brandTokensOf,
  extractLogoCandidates,
  hitsBrand,
  isAggregatorHost,
  judgeLogo,
  pickLogo,
  pickPinnedLogo,
  registrableHost,
  sniffImage,
  type FetchedImage,
  type LogoCandidate,
  type PickDeps,
} from '../logo-picker.js';

function pad(bytes: number[], to = 600): Uint8Array {
  const out = new Uint8Array(Math.max(to, bytes.length));
  out.set(bytes);
  return out;
}

function png(w: number, h: number, size = 600): Uint8Array {
  const b = new Array<number>(24).fill(0);
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].forEach((v, i) => {
    b[i] = v;
  });
  b[11] = 13;
  'IHDR'.split('').forEach((c, i) => {
    b[12 + i] = c.charCodeAt(0);
  });
  [w, h].forEach((v, i) => {
    b[16 + i * 4] = (v >>> 24) & 255;
    b[17 + i * 4] = (v >>> 16) & 255;
    b[18 + i * 4] = (v >>> 8) & 255;
    b[19 + i * 4] = v & 255;
  });
  return pad(b, size);
}

function gifWithVersion(version: string, w: number, h: number): Uint8Array {
  const header = version.split('').map(c => c.charCodeAt(0));
  return pad([...header, w & 255, (w >> 8) & 255, h & 255, (h >> 8) & 255]);
}

function jpeg(w: number, h: number): Uint8Array {
  return pad([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0,
    17,
    8,
    (h >> 8) & 255,
    h & 255,
    (w >> 8) & 255,
    w & 255,
    3,
    1,
    0x22,
    0,
  ]);
}

function img(url: string, bytes: Uint8Array = png(300, 300)): FetchedImage {
  return { url, contentType: 'image/png', bytes };
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function withUtf8Bom(text: string): Uint8Array {
  const body = encode(text);
  const out = new Uint8Array(3 + body.length);
  out[0] = 0xef;
  out[1] = 0xbb;
  out[2] = 0xbf;
  out.set(body, 3);
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* 1. pickLogo: fail-closed URLs, fetchImage error handling, and structural/getter guards     */
/* ------------------------------------------------------------------------------------------ */

test('#5573 pickLogo fails closed on unparseable, credentialed, whitespace, control-char, and empty-host redirect URLs', async () => {
  const badFinalUrls = [
    'https://[invalid-ipv6',
    'not-a-url',
    'https://user:pass@acb.com.vn/logo.png',
    'https://user@acb.com.vn/logo.png',
    'https://:pass@acb.com.vn/logo.png',
    'https://@acb.com.vn/logo.png',
    'https://acb.com.vn/logo.png ',
    ' https://acb.com.vn/logo.png',
    'https://acb.com.vn/lo go.png',
    'https://acb.com.vn/lo\u0000go.png',
    'https://acb.com.vn/lo\ngo.png',
    'https://acb.com.vn/lo\u001fgo.png',
    'https://acb.com.vn/lo\u007fgo.png',
    'https://acb.com.vn/lo\u0085go.png',
    'https://acb.com.vn/lo\uD800go.png',
    'https://acb.com.vn/lo\uDC00go.png',
    'https:///logo.png',
    'https://:443/logo.png',
    'https://./logo.png',
    'https://.../logo.png',
    'http://acb.com.vn/logo.png',
  ];

  for (const finalUrl of badFinalUrls) {
    const res = await pickLogo(
      [{ url: 'https://acb.com.vn/logo.png', source: 'jsonld', sizeHint: 0 }],
      'https://acb.com.vn/',
      {
        fetchImage: async () => img(finalUrl),
      }
    );
    assert.equal(res.logo, null, `expected null logo for redirect ${JSON.stringify(finalUrl)}`);
    assert.deepEqual(
      res.rejected.map(r => r.reason),
      ['insecure'],
      `expected insecure for redirect ${JSON.stringify(finalUrl)}`
    );
  }

  // Redirect to trailing-dot aggregator fails as aggregator
  for (const aggUrl of [
    'https://clearbit.com./acb.png',
    'https://logo.clearbit.com.../acb.png',
    'https://cdn.brandfetch.io../acb.png',
  ]) {
    const res = await pickLogo(
      [{ url: 'https://acb.com.vn/logo.png', source: 'jsonld', sizeHint: 0 }],
      'https://acb.com.vn/',
      { fetchImage: async () => img(aggUrl) }
    );
    assert.equal(res.logo, null);
    assert.deepEqual(
      res.rejected.map(r => r.reason),
      ['aggregator'],
      `expected aggregator for ${aggUrl}`
    );
  }
});

test('#5573 pickLogo rejects insecure candidate URLs before calling fetchImage', async () => {
  const badCandidateUrls = [
    'https://user:pass@acb.com.vn/logo.png',
    'https://@acb.com.vn/logo.png',
    'https://acb.com.vn/logo.png ',
    'https://acb.com.vn/bad\u0000.png',
    'https://acb.com.vn/bad\uD800.png',
    'https:///logo.png',
    'https://.../logo.png',
    'https://[invalid',
    'http://acb.com.vn/logo.png',
    'javascript:alert(1)',
  ];

  let fetchCount = 0;
  const res = await pickLogo(
    badCandidateUrls.map(url => ({ url, source: 'jsonld' as const, sizeHint: 0 })),
    'https://acb.com.vn/',
    {
      fetchImage: async url => {
        fetchCount += 1;
        return img(url);
      },
    }
  );
  assert.equal(fetchCount, 0, 'insecure candidates must never be fetched');
  assert.equal(res.logo, null);
  assert.equal(res.rejected.length, badCandidateUrls.length);
  assert.ok(res.rejected.every(r => r.reason === 'insecure'));

  // pickPinnedLogo with invalid URL never fetches
  const pinnedBad = await pickPinnedLogo(
    'https://user:pass@acb.com.vn/logo.png',
    'https://acb.com.vn/',
    {
      fetchImage: async url => {
        fetchCount += 1;
        return img(url);
      },
    }
  );
  assert.equal(fetchCount, 0);
  assert.equal(pinnedBad.logo, null);
  assert.equal(pinnedBad.rejected[0]?.reason, 'insecure');
});

test('#5573 pickLogo catches deps.fetchImage throws as fetch-failed and continues to the next candidate', async () => {
  let calls = 0;
  const res = await pickLogo(
    [
      { url: 'https://acb.com.vn/first.png', source: 'jsonld', sizeHint: 0 },
      { url: 'https://acb.com.vn/second.png', source: 'itemprop', sizeHint: 0 },
    ],
    'https://acb.com.vn/',
    {
      fetchImage: async url => {
        calls += 1;
        if (calls === 1) throw new Error('ECONNRESET');
        return img(url);
      },
    }
  );
  assert.equal(res.logo?.url, 'https://acb.com.vn/second.png');
  assert.equal(res.logo?.source, 'itemprop');
  assert.equal(res.logo?.sameSite, true);
  assert.deepEqual(
    res.rejected.map(r => r.reason),
    ['fetch-failed']
  );
});

test('#5573 pickLogo validates candidates, deps, and fetched image with dense-array, MAX_CANDIDATES, plain-record, and getter guards', async () => {
  // 1. Malformed candidates / deps fail closed without throwing
  const okDeps: PickDeps = { fetchImage: async url => img(url) };
  assert.deepEqual(await pickLogo(null as unknown as LogoCandidate[], 'https://a.vn/', okDeps), {
    logo: null,
    rejected: [],
    candidates: 0,
  });
  assert.deepEqual(
    await pickLogo(
      [{ url: 'https://a.vn/l.png', source: 'jsonld', sizeHint: 0 }],
      'https://a.vn/',
      null as unknown as PickDeps
    ),
    { logo: null, rejected: [], candidates: 0 }
  );
  assert.deepEqual(
    await pickLogo(
      [{ url: 'https://a.vn/l.png', source: 'jsonld', sizeHint: 0 }],
      'https://a.vn/',
      new Map() as unknown as PickDeps
    ),
    { logo: null, rejected: [], candidates: 0 }
  );

  // Revoked proxy deps and revoked proxy candidates
  const { proxy: revokedDeps, revoke: revokeDeps } = Proxy.revocable(okDeps, {});
  revokeDeps();
  assert.deepEqual(
    await pickLogo(
      [{ url: 'https://a.vn/l.png', source: 'jsonld', sizeHint: 0 }],
      'https://a.vn/',
      revokedDeps
    ),
    { logo: null, rejected: [], candidates: 0 }
  );
  const { proxy: revokedCandidates, revoke: revokeCandidates } = Proxy.revocable(
    [{ url: 'https://a.vn/l.png', source: 'jsonld' as const, sizeHint: 0 }],
    {}
  );
  revokeCandidates();
  assert.deepEqual(await pickLogo(revokedCandidates, 'https://a.vn/', okDeps), {
    logo: null,
    rejected: [],
    candidates: 0,
  });

  // Throwing getter on deps.fetchImage
  const throwingDeps = Object.defineProperty({}, 'fetchImage', {
    get() {
      throw new Error('deps boom');
    },
  }) as unknown as PickDeps;
  assert.deepEqual(
    await pickLogo(
      [{ url: 'https://a.vn/l.png', source: 'jsonld', sizeHint: 0 }],
      'https://a.vn/',
      throwingDeps
    ),
    { logo: null, rejected: [], candidates: 0 }
  );

  // 2. MAX_CANDIDATES cap: never fetches more than MAX_CANDIDATES entries
  const many: LogoCandidate[] = Array.from({ length: MAX_CANDIDATES + 8 }, (_, i) => ({
    url: `https://a.vn/logo-${i}.png`,
    source: 'icon',
    sizeHint: 0,
  }));
  let fetchedCount = 0;
  const capped = await pickLogo(many, 'https://a.vn/', {
    fetchImage: async () => {
      fetchedCount += 1;
      return null;
    },
  });
  assert.equal(fetchedCount, MAX_CANDIDATES);
  assert.equal(capped.candidates, MAX_CANDIDATES);
  assert.equal(capped.rejected.length, MAX_CANDIDATES);

  // 3. Dense-array guard + throwing index + non-plain-record + throwing candidate property
  const sparse: unknown[] = new Array(5);
  Object.defineProperty(sparse, '1', {
    enumerable: true,
    get() {
      throw new Error('index getter boom');
    },
  });
  sparse[2] = new Date();
  sparse[3] = Object.defineProperty({ source: 'jsonld', sizeHint: 0 }, 'url', {
    get() {
      throw new Error('candidate url boom');
    },
  });
  sparse[4] = { url: 'https://a.vn/good.png', source: 'jsonld', sizeHint: 0 };

  const protoArray = Array.prototype as unknown as Record<number, unknown>;
  Object.defineProperty(protoArray, 0, {
    value: { url: 'https://evil.example/proto.png', source: 'jsonld', sizeHint: 0 },
    configurable: true,
    writable: true,
  });
  try {
    const denseRes = await pickLogo(
      sparse as unknown as readonly LogoCandidate[],
      'https://a.vn/',
      okDeps
    );
    assert.equal(denseRes.logo?.url, 'https://a.vn/good.png');
    assert.equal(denseRes.candidates, 1);
  } finally {
    delete protoArray[0];
  }

  // 4. Malformed / throwing / TOCTOU fetched image objects
  const { proxy: revokedImg, revoke: revokeImg } = Proxy.revocable(img('https://a.vn/x.png'), {});
  revokeImg();
  const throwingImg = Object.defineProperty(
    { contentType: 'image/png', bytes: png(300, 300) },
    'url',
    {
      get() {
        throw new Error('image url boom');
      },
    }
  ) as unknown as FetchedImage;

  const malformedResponses: unknown[] = [
    new Date(),
    revokedImg,
    throwingImg,
    { url: 123, contentType: 'image/png', bytes: png(300, 300) },
    { url: 'https://a.vn/bad-bytes.png', contentType: 'image/png', bytes: [0x89, 0x50] },
    img('https://a.vn/final-ok.png'),
  ];
  let idx = 0;
  const mixedRes = await pickLogo(
    malformedResponses.map((_, i) => ({
      url: `https://a.vn/c-${i}.png`,
      source: 'jsonld' as const,
      sizeHint: 0,
    })),
    'https://a.vn/',
    {
      fetchImage: async () => malformedResponses[idx++] as FetchedImage,
    }
  );
  assert.equal(mixedRes.logo?.url, 'https://a.vn/final-ok.png');
  // Resolving a revoked proxy through an async function rejects during Promise `.then` lookup,
  // which pickLogo catches as fetch-failed and continues safely.
  assert.deepEqual(
    mixedRes.rejected.map(r => r.reason),
    ['not-an-image', 'fetch-failed', 'not-an-image', 'insecure', 'not-an-image']
  );

  // 5. TOCTOU getter on image.url must be read only once
  let urlReads = 0;
  const toctouImg = {
    contentType: 'image/png',
    bytes: png(300, 300),
    get url(): string {
      urlReads += 1;
      return urlReads === 1 ? 'https://a.vn/safe.png' : 'https://clearbit.com/evil.png';
    },
  } as unknown as FetchedImage;
  const toctouRes = await pickLogo(
    [{ url: 'https://a.vn/safe.png', source: 'jsonld', sizeHint: 0 }],
    'https://a.vn/',
    { fetchImage: async () => toctouImg }
  );
  assert.equal(urlReads, 1, 'image.url getter must be read strictly once');
  assert.equal(toctouRes.logo?.url, 'https://a.vn/safe.png');
});

/* ------------------------------------------------------------------------------------------ */
/* 2. isAggregatorHost & registrableHost: trailing dots & invalid input guards                */
/* ------------------------------------------------------------------------------------------ */

test('#5573 isAggregatorHost and registrableHost strip all trailing dots and guard invalid inputs', () => {
  // Trailing dots stripped cleanly
  assert.equal(isAggregatorHost('clearbit.com.'), true);
  assert.equal(isAggregatorHost('clearbit.com...'), true);
  assert.equal(isAggregatorHost('cdn.brandfetch.io..'), true);
  assert.equal(isAggregatorHost('www.acb.com.vn.'), false);
  assert.equal(isAggregatorHost('www.acb.com.vn...'), false);
  assert.equal(registrableHost('www.vietcombank.com.vn.'), 'vietcombank.com.vn');
  assert.equal(registrableHost('www.vietcombank.com.vn...'), 'vietcombank.com.vn');
  assert.equal(registrableHost('vnpt.vn..'), 'vnpt.vn');

  // Non-string, empty, dot-only, malformed, control-char, and surrogate inputs
  const invalidHosts: unknown[] = [
    null,
    undefined,
    123,
    {},
    [],
    '',
    '   ',
    '.',
    '...',
    '.acb.com.vn',
    'www..acb.com.vn',
    'www.acb .com.vn',
    'www.acb.com.vn\u0000',
    'www.acb.com.vn\n',
    'www.acb.com.vn\t',
    'www.acb.com.vn\u0085',
    'www.acb.com.vn\uD800',
    'www.acb.com.vn\uDC00',
  ];
  for (const bad of invalidHosts) {
    assert.equal(
      isAggregatorHost(bad as string),
      true,
      `isAggregatorHost must fail closed for ${JSON.stringify(bad)}`
    );
    assert.equal(
      registrableHost(bad as string),
      '',
      `registrableHost must return empty string for ${JSON.stringify(bad)}`
    );
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 3. NAMED_ENTITIES null-prototype lookup & codePoint surrogate/control rejection            */
/* ------------------------------------------------------------------------------------------ */

test('#5573 NAMED_ENTITIES prevents prototype walking and codePoint rejects surrogates and control chars', () => {
  // Prototype properties like &constructor;, &toString;, &valueOf; remain literal
  const protoHtml =
    '<link rel="icon" sizes="180x180" href="https://a.vn/logo.png?a=&constructor;&amp;b=&toString;&amp;c=&valueOf;">';
  const protoCandidates = extractLogoCandidates(protoHtml, 'https://a.vn/');
  assert.equal(
    protoCandidates[0]?.url,
    'https://a.vn/logo.png?a=&constructor;&b=&toString;&c=&valueOf;'
  );

  // Polluted short Object.prototype property is never resolved
  const objProto = Object.prototype as Record<string, unknown>;
  Object.defineProperty(objProto, 'zzqx', {
    value: 'POLLUTED',
    configurable: true,
    writable: true,
  });
  try {
    const pollutedHtml = '<link rel="icon" sizes="180x180" href="https://a.vn/logo.png?k=&zzqx;">';
    const c = extractLogoCandidates(pollutedHtml, 'https://a.vn/');
    assert.equal(c[0]?.url, 'https://a.vn/logo.png?k=&zzqx;');
  } finally {
    delete objProto.zzqx;
  }

  // Lone surrogates, NUL, C0, DEL, C1, and out-of-range numeric entities are dropped cleanly
  const entityHtml =
    '<meta property="og:image" content="https://a.vn/lo&#x00;&#0;&#x01;&#x1F;&#x7F;&#x80;&#x85;&#x9F;&#xD800;&#55296;&#xDFFF;&#57343;&#x110000;go&#x41;.png?x=1&amp;y=2">';
  const entityCandidates = extractLogoCandidates(entityHtml, 'https://a.vn/');
  assert.deepEqual(entityCandidates, [
    { url: 'https://a.vn/logoA.png?x=1&y=2', source: 'og-image', sizeHint: 0 },
  ]);
});

/* ------------------------------------------------------------------------------------------ */
/* 4. logoFromJsonLd depth/output bounds & extractLogoCandidates hardening                    */
/* ------------------------------------------------------------------------------------------ */

test('#5573 extractLogoCandidates bounds JSON-LD nested array recursion, total output, block size, and attr count', () => {
  // 1. Deeply nested logo array (depth 100) does not overflow stack and respects depth cap
  let nested: unknown = 'https://a.vn/deep.png';
  for (let i = 0; i < 100; i += 1) {
    nested = [nested];
  }
  const deepHtml = `<script type="application/ld+json">${JSON.stringify({ '@type': 'Organization', logo: nested })}</script>`;
  assert.deepEqual(extractLogoCandidates(deepHtml, 'https://a.vn/'), []);

  // Shallow nested array within depth bound still resolves
  const shallowHtml = `<script type="application/ld+json">${JSON.stringify({ '@type': 'Organization', logo: [['https://a.vn/shallow.png']] })}</script>`;
  assert.deepEqual(extractLogoCandidates(shallowHtml, 'https://a.vn/'), [
    { url: 'https://a.vn/shallow.png', source: 'jsonld', sizeHint: 0 },
  ]);

  // 2. Wide JSON-LD graph is bounded to MAX_CANDIDATES
  const wideGraph = Array.from({ length: 80 }, (_, i) => ({
    '@type': 'Organization',
    logo: Array.from({ length: 5 }, (_, j) => `https://a.vn/logo-${i}-${j}.png`),
  }));
  const wideHtml = `<script type="application/ld+json">${JSON.stringify({ '@graph': wideGraph })}</script>`;
  const wideRes = extractLogoCandidates(wideHtml, 'https://a.vn/');
  assert.equal(wideRes.length, MAX_CANDIDATES);

  // 3. Object.prototype pollution for JSON-LD keys is ignored via Object.hasOwn
  const objProto = Object.prototype as Record<string, unknown>;
  Object.defineProperty(objProto, 'logo', {
    value: 'https://evil.example/proto-logo.png',
    configurable: true,
    writable: true,
  });
  try {
    const cleanJsonLd =
      '<script type="application/ld+json">{"@type":"Organization","name":"ACB"}</script>';
    assert.deepEqual(extractLogoCandidates(cleanJsonLd, 'https://acb.com.vn/'), []);
  } finally {
    delete objProto.logo;
  }

  // 4. Oversized JSON-LD block (> 100 KB) skipped; subsequent smaller block still extracted
  const hugeBlock = `
    <script type="application/ld+json">{"@type":"Organization","description":"${'x'.repeat(110_000)}","logo":"https://a.vn/huge.png"}</script>
    <script type="application/ld+json">{"@type":"Organization","logo":"https://a.vn/ok.png"}</script>
  `;
  assert.deepEqual(extractLogoCandidates(hugeBlock, 'https://a.vn/'), [
    { url: 'https://a.vn/ok.png', source: 'jsonld', sizeHint: 0 },
  ]);

  // 5. parseAttrs attribute cap (64) stops stuffed tags
  const dummyAttrs = Array.from({ length: 80 }, (_, i) => `data-x${i}="1"`).join(' ');
  const stuffedHtml = `
    <meta ${dummyAttrs} property="og:image" content="https://a.vn/past-cap.png" />
    <meta property="og:image" content="https://a.vn/normal.png" />
  `;
  assert.deepEqual(extractLogoCandidates(stuffedHtml, 'https://a.vn/'), [
    { url: 'https://a.vn/normal.png', source: 'og-image', sizeHint: 0 },
  ]);

  // 6. Malformed html/pageUrl inputs degrade cleanly
  assert.deepEqual(extractLogoCandidates(null as unknown as string, 'https://a.vn/'), []);
  assert.deepEqual(
    extractLogoCandidates('<meta property="og:image" content="/a.png" />', 'https://a.vn/\uD800'),
    []
  );
  assert.deepEqual(
    extractLogoCandidates(
      '<meta property="og:image" content="/a.png" />',
      'https://user:pass@a.vn/'
    ),
    []
  );
  assert.deepEqual(
    extractLogoCandidates(
      '<meta property="og:image" content="https://@a.vn/a.png" />',
      'https://a.vn/'
    ),
    []
  );
  assert.deepEqual(
    extractLogoCandidates('<meta property="og:image" content="https:///a.png" />', 'https://a.vn/'),
    []
  );
});

/* ------------------------------------------------------------------------------------------ */
/* 5. sniffImage, svgInfo, judgeLogo, brandTokensOf, and hitsBrand                            */
/* ------------------------------------------------------------------------------------------ */

test('#5573 sniffImage enforces all 8 PNG magic bytes, strict GIF87a/GIF89a, Uint8Array/size bounds, and UTF-8 BOM for SVG', () => {
  // PNG: valid 8-byte magic passes; corrupting bytes 4..7 fails; 0 or > 0x7fffffff dims fail
  assert.deepEqual(sniffImage(png(200, 100)), { format: 'png', width: 200, height: 100 });
  for (const idx of [4, 5, 6, 7]) {
    const corrupted = png(200, 100);
    corrupted[idx] = 0x00;
    assert.equal(sniffImage(corrupted), null, `PNG byte ${idx} corruption must return null`);
  }
  assert.equal(sniffImage(png(0, 100)), null);
  assert.equal(sniffImage(png(100, 0)), null);
  assert.equal(sniffImage(png(0x80000000, 100)), null);
  assert.equal(sniffImage(png(200, 100).subarray(0, 23)), null);

  // GIF: strict GIF87a and GIF89a only; zero dims fail
  assert.deepEqual(sniffImage(gifWithVersion('GIF87a', 120, 80)), {
    format: 'gif',
    width: 120,
    height: 80,
  });
  assert.deepEqual(sniffImage(gifWithVersion('GIF89a', 150, 90)), {
    format: 'gif',
    width: 150,
    height: 90,
  });
  for (const badGif of ['GIF800', 'GIF89b', 'GIF8xx', 'GIF87b']) {
    assert.equal(
      sniffImage(gifWithVersion(badGif, 120, 80)),
      null,
      `non-standard GIF header ${badGif} must return null`
    );
  }
  assert.equal(sniffImage(gifWithVersion('GIF89a', 0, 80)), null);
  assert.equal(sniffImage(gifWithVersion('GIF89a', 80, 0)), null);

  // JPEG zero dims fail
  assert.equal(sniffImage(jpeg(0, 100)), null);
  assert.equal(sniffImage(jpeg(100, 0)), null);

  // Non-Uint8Array, empty, and oversized (> 5 MB) bounds
  assert.equal(sniffImage(null as unknown as Uint8Array), null);
  assert.equal(sniffImage(undefined as unknown as Uint8Array), null);
  assert.equal(sniffImage([0x89, 0x50, 0x4e, 0x47] as unknown as Uint8Array), null);
  assert.equal(sniffImage('not bytes' as unknown as Uint8Array), null);
  assert.equal(sniffImage(new Uint8Array(0)), null);
  assert.equal(sniffImage(new Uint8Array(5_000_001)), null);

  // UTF-8 BOM handling for SVG (safe and unsafe)
  assert.deepEqual(
    sniffImage(
      withUtf8Bom(
        '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><rect/></svg>'
      )
    ),
    { format: 'svg', width: 240, height: 120 }
  );
  assert.equal(
    sniffImage(
      withUtf8Bom('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    ),
    'unsafe-svg'
  );
  assert.equal(sniffImage(withUtf8Bom('<html><body>nope</body></html>')), null);
});

test('#5573 svgInfo rejects data:/vbscript:, <!ENTITY, active embed/animation tags, and control-char/null-byte obfuscation', () => {
  const unsafeSvgs = [
    // data: and vbscript: schemes (plain, raster-embed blanket reject, whitespace-split, entity-encoded)
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><image href="data:image/svg+xml;base64,PHN2Zz4="/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><image href="data:image/png;base64,iVBORw0KGgo="/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><a href="d a t a :text/html,hi"><rect/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><a href="&#x64;ata:text/html,hi"><rect/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><a href="vbscript:msgbox(1)"><rect/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><a href="v b script:msgbox(1)"><rect/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><a href="vb&#9;script:msgbox(1)"><rect/></a></svg>',
    // <!ENTITY in DOCTYPE prolog and inside body
    '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><text>&xxe;</text></svg>',
    '<?xml version="1.0"?><!DOCTYPE svg [ <!ENTITY a "1"> ]><svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><!ENTITY boom "x"></svg>',
    // Active / embedding / SMIL animation tags (plain and namespaced)
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><iframe src="https://evil.example"/></iframe></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><x:iframe src="https://evil.example"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><embed src="https://evil.example"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><object data="https://evil.example"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><animate attributeName="href" to="x"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><svg:animateTransform attributeName="transform"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><set attributeName="href" to="x"/></svg>',
    // Slash-separated event handler
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect/onload="alert(1)"/></svg>',
    // Raw NUL byte and illegal C0/C1 control-char obfuscation
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><scr\u0000ipt>alert(1)</scr\u0000ipt></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><a href="java\u0000script:alert(1)"><rect/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect on\u0001load="alert(1)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect fill="\u007fred"/></svg>',
    // Numeric entity NUL obfuscation
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><scr&#0;ipt>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><a href="java&#x00;script:alert(1)"><rect/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect on&#0;load="alert(1)"/></svg>',
  ];

  for (const raw of unsafeSvgs) {
    assert.equal(
      sniffImage(encode(raw)),
      'unsafe-svg',
      `expected unsafe-svg for ${JSON.stringify(raw)}`
    );
    assert.deepEqual(
      judgeLogo(img('https://a.vn/x.svg', encode(raw)), 'jsonld'),
      { ok: false, reason: 'unsafe-svg' },
      `judgeLogo must reject ${JSON.stringify(raw)}`
    );
  }

  // Benign SVG with data-name attribute and metadata namespace prefix must still pass
  const benignSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:metadata="http://example.com/ns" width="200" height="100" data-name="acb-logo"><metadata:title>ACB</metadata:title><rect width="200" height="100"/></svg>';
  assert.deepEqual(sniffImage(encode(benignSvg)), { format: 'svg', width: 200, height: 100 });
  assert.equal(judgeLogo(img('https://a.vn/acb.svg', encode(benignSvg)), 'jsonld').ok, true);

  // Oversized root <svg ...> tag (> 4,000 chars) fails closed instead of falling back to null dims
  const paddedRootSvg = `<svg xmlns="http://www.w3.org/2000/svg" data-pad="${'x'.repeat(4_100)}" width="10" height="10"><rect/></svg>`;
  assert.equal(sniffImage(encode(paddedRootSvg)), null);
  assert.deepEqual(judgeLogo(img('https://a.vn/padded.svg', encode(paddedRootSvg)), 'jsonld'), {
    ok: false,
    reason: 'not-an-image',
  });
});

test('#5573 hitsBrand, brandTokensOf, and judgeLogo guard malformed inputs and block empty-token bypass', () => {
  // Empty / whitespace / punctuation / control-char tokens must NEVER match
  assert.equal(hitsBrand('anything-at-all', ['']), false);
  assert.equal(hitsBrand('anything-at-all', ['   ', '---', '!!!']), false);
  assert.equal(hitsBrand('anything-at-all', ['\u0000', 'acb\uD800']), false);
  assert.equal(hitsBrand('', ['acb']), false);
  assert.equal(hitsBrand(null as unknown as string, ['acb']), false);
  assert.equal(hitsBrand('acb', null as unknown as string[]), false);

  // Sparse & throwing-getter tokens array handled safely
  const badTokens: unknown[] = new Array(3);
  Object.defineProperty(badTokens, '1', {
    enumerable: true,
    get() {
      throw new Error('token getter boom');
    },
  });
  badTokens[2] = 'techcombank';
  assert.equal(hitsBrand('techcombank-logo.png', badTokens as string[]), true);

  // Vietnamese d-stroke folding works consistently in hitsBrand
  assert.equal(hitsBrand('Đông Á Bank', ['donga']), true);

  // Empty brand token must NOT bypass og:image not-a-logo guard in judgeLogo
  assert.deepEqual(
    judgeLogo(img('https://a.vn/uploads/random-hero.png', png(300, 300)), 'og-image', ['']),
    { ok: false, reason: 'not-a-logo' }
  );

  // brandTokensOf guards non-string arguments cleanly
  assert.deepEqual(
    brandTokensOf(
      null as unknown as string,
      undefined as unknown as string,
      42 as unknown as string
    ),
    []
  );
  assert.ok(brandTokensOf(null as unknown as string, 'Techcombank').includes('techcombank'));

  // judgeLogo guards null, non-plain-record, revoked proxy, throwing getter, bad bytes, bad url, bad source
  assert.deepEqual(judgeLogo(null as unknown as FetchedImage, 'jsonld'), {
    ok: false,
    reason: 'not-an-image',
  });
  assert.deepEqual(judgeLogo(new Date() as unknown as FetchedImage, 'jsonld'), {
    ok: false,
    reason: 'not-an-image',
  });
  const { proxy: revoked, revoke } = Proxy.revocable(img('https://a.vn/l.png'), {});
  revoke();
  assert.deepEqual(judgeLogo(revoked, 'jsonld'), { ok: false, reason: 'not-an-image' });
  assert.deepEqual(
    judgeLogo(
      { url: 'https://a.vn/l\u0000.png', contentType: 'image/png', bytes: png(300, 300) },
      'jsonld'
    ),
    { ok: false, reason: 'insecure' }
  );
  assert.deepEqual(
    judgeLogo(
      {
        url: 'https://a.vn/l.png',
        contentType: 'image/png',
        bytes: 'nope',
      } as unknown as FetchedImage,
      'jsonld'
    ),
    { ok: false, reason: 'not-an-image' }
  );
  assert.deepEqual(judgeLogo(img('https://a.vn/l.png'), 'invalid-source' as unknown as 'jsonld'), {
    ok: false,
    reason: 'not-a-logo',
  });
});

import assert from 'node:assert/strict';
import {
  GA_CONNECT_ORIGINS,
  GA_SCRIPT_ELEMENT_ID,
  GA_SCRIPT_ORIGIN,
  buildGaScriptSrc,
  sanitizeGaMeasurementId,
} from '@/lib/analytics';
import { injectGoogleAnalytics } from '@/components/analytics/GoogleAnalytics';
import {
  buildContentSecurityPolicy,
  buildInlineScriptPolicy,
  buildPageMetaCsp,
} from '@/lib/csp';
import { sanitizeGaMeasurementId as envSanitizeGaMeasurementId } from '@/env.mjs';

async function main() {
  // 1. Valid GA4 Measurement IDs are accepted and trimmed.
  for (const [raw, expected] of [
    ['G-ABCD1234', 'G-ABCD1234'],
    ['  G-XYZ9876543  ', 'G-XYZ9876543'],
    ['G-1234', 'G-1234'],
    ['G-ABCDEFGHIJ0123456789', 'G-ABCDEFGHIJ0123456789'],
  ] as const) {
    assert.equal(sanitizeGaMeasurementId(raw), expected);
    assert.equal(envSanitizeGaMeasurementId(raw), expected);
    assert.equal(
      buildGaScriptSrc(raw),
      `${GA_SCRIPT_ORIGIN}/gtag/js?id=${expected}`
    );
  }

  // 2. Hostile, non-GA4, control-char, lone-surrogate, or malformed IDs are rejected.
  for (const bad of [
    undefined,
    null,
    '',
    '   ',
    12345,
    {},
    ['G-ABCD1234'],
    'UA-123456-1',
    'GTM-ABCDEFG',
    'g-abcd1234',
    'G-123',
    `G-${'A'.repeat(21)}`,
    'G-ABCD 1234',
    "G-ABCD1234';alert(1)//",
    'G-ABCD1234\r\nX-Evil: 1',
    'G-ABCD1234\u0000',
    'G-ABCD1234\u200b',
    'G-ABCD\uD8001234',
    'G-ABCD\uDC001234',
  ]) {
    assert.equal(
      sanitizeGaMeasurementId(bad),
      null,
      `sanitizeGaMeasurementId must reject ${String(bad)}`
    );
    assert.equal(
      envSanitizeGaMeasurementId(bad),
      undefined,
      `env sanitizeGaMeasurementId must reject ${String(bad)}`
    );
    assert.equal(buildGaScriptSrc(bad), null);
  }

  // 3. CSP helpers keep exact default behavior when GA4 is unset or invalid,
  //    and add only GA4 hosts when a valid Measurement ID is provided.
  const validId = 'G-RATEVN2026';
  assert.equal(
    buildPageMetaCsp({ gaMeasurementId: 'not-valid' }),
    buildPageMetaCsp()
  );
  assert.match(
    buildPageMetaCsp({ gaMeasurementId: validId }),
    /script-src 'self' 'unsafe-inline' https:\/\/www\.googletagmanager\.com;/
  );
  assert.match(
    buildInlineScriptPolicy({ gaMeasurementId: validId }),
    /script-src 'self' 'unsafe-inline' https:\/\/www\.googletagmanager\.com;/
  );

  // Cached pages add googletagmanager to script-src and GA endpoints to connect-src.
  const cachedWithGa = buildContentSecurityPolicy('', {
    cached: true,
    gaMeasurementId: validId,
  });
  assert.match(
    cachedWithGa,
    /script-src 'self' 'unsafe-inline' https:\/\/www\.googletagmanager\.com;/
  );
  for (const origin of GA_CONNECT_ORIGINS) {
    assert.ok(
      cachedWithGa.includes(origin),
      `cached CSP must allow connect-src origin ${origin}`
    );
  }

  // Dynamic pages preserve strict nonce + strict-dynamic without host allowlists in script-src,
  // while still allowing GA4 connect-src endpoints.
  const dynamicWithGa = buildContentSecurityPolicy('n0nce', {
    cached: false,
    gaMeasurementId: validId,
  });
  const dynamicScriptSrc = dynamicWithGa
    .split('; ')
    .find((d) => d.startsWith('script-src '));
  assert.ok(dynamicScriptSrc);
  assert.doesNotMatch(
    dynamicScriptSrc,
    /googletagmanager\.com/,
    'dynamic pages rely on nonce + strict-dynamic, not host allowlists in script-src'
  );
  assert.match(dynamicScriptSrc, /'strict-dynamic'/);
  for (const origin of GA_CONNECT_ORIGINS) {
    assert.ok(
      dynamicWithGa.includes(origin),
      `dynamic CSP must allow connect-src origin ${origin}`
    );
  }

  // Invalid GA ID never weakens CSP.
  const dynamicBadGa = buildContentSecurityPolicy('n0nce', {
    gaMeasurementId: "G-BAD'; script-src *",
  });
  assert.equal(dynamicBadGa, buildContentSecurityPolicy('n0nce'));

  // 4. injectGoogleAnalytics initializes dataLayer/gtag and appends gtag.js idempotently.
  const appended: Array<{ id: string; async: boolean; src: string }> = [];
  const fakeWin = {
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  } as Parameters<typeof injectGoogleAnalytics>[1];
  const fakeDoc = {
    readyState: 'complete',
    getElementById(id: string) {
      return appended.find((node) => node.id === id) ?? null;
    },
    createElement() {
      return { id: '', async: false, src: '' };
    },
    head: {
      appendChild(node: { id: string; async: boolean; src: string }) {
        appended.push(node);
        return node;
      },
    },
    documentElement: null,
  };

  assert.equal(injectGoogleAnalytics('bad-id', fakeWin, fakeDoc), false);
  assert.equal(appended.length, 0);

  assert.equal(injectGoogleAnalytics(validId, fakeWin, fakeDoc), true);
  assert.equal(appended.length, 1);
  assert.deepEqual(appended[0], {
    id: GA_SCRIPT_ELEMENT_ID,
    async: true,
    src: `https://www.googletagmanager.com/gtag/js?id=${validId}`,
  });
  assert.ok(Array.isArray(fakeWin.dataLayer));
  assert.equal(fakeWin.dataLayer.length, 2);
  assert.equal((fakeWin.dataLayer[0] as IArguments)[0], 'js');
  assert.ok((fakeWin.dataLayer[0] as IArguments)[1] instanceof Date);
  assert.equal((fakeWin.dataLayer[1] as IArguments)[0], 'config');
  assert.equal((fakeWin.dataLayer[1] as IArguments)[1], validId);
  assert.deepEqual((fakeWin.dataLayer[1] as IArguments)[2], {
    transport_type: 'beacon',
  });

  // Second call is a no-op (React Strict Mode / double-mount safety).
  assert.equal(injectGoogleAnalytics(validId, fakeWin, fakeDoc), false);
  assert.equal(appended.length, 1);
  assert.equal(fakeWin.dataLayer.length, 2);

  console.warn(
    '  ✅ Google Analytics 4 sanitizer, CSP, and loader tests passed'
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

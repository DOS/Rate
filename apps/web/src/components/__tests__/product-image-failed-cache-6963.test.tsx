import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import ProductImage, {
  clearFailedProductImageUrls,
  FAILED_PRODUCT_IMAGE_TTL_MS,
  hasFailedProductImageUrl,
  MAX_FAILED_PRODUCT_IMAGE_URLS,
  pickClientProductImageCandidate,
  rememberFailedProductImageUrl,
  resolveProductImageCandidates,
} from '../elementary/ProductImage';

const webSrc = path.resolve(__dirname, '../..');

function withSimulatedBrowser(fn: () => void): void {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', {
    value: {},
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: {},
    configurable: true,
    writable: true,
  });
  try {
    fn();
  } finally {
    clearFailedProductImageUrls();
    if (prevWindow) {
      Object.defineProperty(globalThis, 'window', prevWindow);
    } else {
      Reflect.deleteProperty(globalThis, 'window');
    }
    if (prevDocument) {
      Object.defineProperty(globalThis, 'document', prevDocument);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
}

test('failed-URL cache is a no-op outside a browser environment', () => {
  const deadUrl = 'https://cdn.example.com/ssr-dead.jpg';
  const backupUrl = 'https://cdn.example.com/ssr-backup.jpg';

  rememberFailedProductImageUrl(deadUrl);
  assert.equal(hasFailedProductImageUrl(deadUrl), false);
  assert.equal(
    pickClientProductImageCandidate([deadUrl, backupUrl], []),
    deadUrl
  );
});

test('cross-instance post-mount lookup skips memoized dead URLs while SSR stays deterministic', () => {
  withSimulatedBrowser(() => {
    const deadUrl = 'https://cdn.example.com/dead-thumb.jpg';
    const backupUrl = 'https://cdn.example.com/backup-thumb.jpg';
    const candidates = [deadUrl, backupUrl];

    // Before failure, the primary URL is chosen.
    assert.equal(pickClientProductImageCandidate(candidates, []), deadUrl);

    // Instance A fails and records the dead URL.
    rememberFailedProductImageUrl(deadUrl);
    assert.equal(hasFailedProductImageUrl(deadUrl), true);

    // Instance B with fresh local state skips straight to the backup URL.
    assert.equal(pickClientProductImageCandidate(candidates, []), backupUrl);

    // SSR output remains deterministic even with the dead URL cached.
    const ssrHtml = renderToStaticMarkup(
      <ProductImage
        src={deadUrl}
        fallbackSrcs={[backupUrl]}
        alt="Compare item"
      />
    );
    assert.match(
      ssrHtml,
      /<img[^>]+src="https:\/\/cdn\.example\.com\/dead-thumb\.jpg"/
    );

    // Once the backup also fails, candidate lookup returns null so placeholder shows.
    rememberFailedProductImageUrl(backupUrl);
    assert.equal(pickClientProductImageCandidate(candidates, []), null);

    // Clearing the cache restores normal resolution.
    clearFailedProductImageUrls();
    assert.equal(hasFailedProductImageUrl(deadUrl), false);
    assert.equal(pickClientProductImageCandidate(candidates, []), deadUrl);
  });
});

test('failed-URL cache is bounded at MAX_FAILED_PRODUCT_IMAGE_URLS with LRU refresh', () => {
  withSimulatedBrowser(() => {
    assert.equal(MAX_FAILED_PRODUCT_IMAGE_URLS, 200);
    const urls = Array.from(
      { length: MAX_FAILED_PRODUCT_IMAGE_URLS + 5 },
      (_, i) => `https://cdn.example.com/dead-${i}.jpg`
    );

    for (let i = 0; i < MAX_FAILED_PRODUCT_IMAGE_URLS; i += 1) {
      rememberFailedProductImageUrl(urls[i]!);
    }
    // Refresh url[0] so url[1] becomes the oldest entry.
    rememberFailedProductImageUrl(urls[0]!);

    // Push 5 new entries -> url[1..5] should be evicted while url[0] survives.
    for (
      let i = MAX_FAILED_PRODUCT_IMAGE_URLS;
      i < MAX_FAILED_PRODUCT_IMAGE_URLS + 5;
      i += 1
    ) {
      rememberFailedProductImageUrl(urls[i]!);
    }

    assert.equal(hasFailedProductImageUrl(urls[0]!), true);
    for (let i = 1; i <= 5; i += 1) {
      assert.equal(
        hasFailedProductImageUrl(urls[i]!),
        false,
        `expected ${urls[i]} to be evicted`
      );
    }
    assert.equal(
      hasFailedProductImageUrl(urls[MAX_FAILED_PRODUCT_IMAGE_URLS + 4]!),
      true
    );
  });
});

test('failed-URL cache ignores unsafe URLs and tracks resized URLs independently', () => {
  withSimulatedBrowser(() => {
    const unsafeUrls = [
      'javascript:alert(1)',
      'data:image/png;base64,AA==',
      'https://user:pass@cdn.example.com/a.jpg',
      'https://cdn.example.com/a.jpg\u0000',
      'https://cdn.example.com/\uD800.jpg',
      '',
    ];
    for (const unsafe of unsafeUrls) {
      rememberFailedProductImageUrl(unsafe);
      assert.equal(hasFailedProductImageUrl(unsafe), false);
    }

    const original =
      'https://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png';
    const backup = 'https://cdn.example.com/backup.jpg';
    const resolved = resolveProductImageCandidates(original, [backup], 128);
    assert.ok(resolved.safeResizedPrimary);

    // Failing the resized rendition skips straight to the original URL.
    rememberFailedProductImageUrl(resolved.safeResizedPrimary);
    assert.equal(
      pickClientProductImageCandidate(resolved.candidates, []),
      original
    );

    // Failing the original URL too skips to the secondary fallback.
    rememberFailedProductImageUrl(original);
    assert.equal(
      pickClientProductImageCandidate(resolved.candidates, []),
      backup
    );
  });
});

test('failed-URL cache expires entries after TTL and skips recording while offline', () => {
  withSimulatedBrowser(() => {
    const deadUrl = 'https://cdn.example.com/transient-5xx.jpg';
    const backupUrl = 'https://cdn.example.com/transient-backup.jpg';
    const t0 = 1_700_000_000_000;

    rememberFailedProductImageUrl(deadUrl, t0);
    assert.equal(hasFailedProductImageUrl(deadUrl, t0 + 1_000), true);
    assert.equal(
      pickClientProductImageCandidate([deadUrl, backupUrl], [], t0 + 1_000),
      backupUrl
    );

    // After TTL elapses, the entry expires and becomes eligible for retry.
    const expiredAt = t0 + FAILED_PRODUCT_IMAGE_TTL_MS;
    assert.equal(
      pickClientProductImageCandidate([deadUrl, backupUrl], [], expiredAt),
      deadUrl
    );
    assert.equal(hasFailedProductImageUrl(deadUrl, expiredAt), false);

    // Offline errors are not cached.
    const prevNavigator = Object.getOwnPropertyDescriptor(
      globalThis,
      'navigator'
    );
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: false },
      configurable: true,
      writable: true,
    });
    try {
      rememberFailedProductImageUrl(deadUrl, expiredAt);
      assert.equal(hasFailedProductImageUrl(deadUrl, expiredAt), false);
    } finally {
      if (prevNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevNavigator);
      } else {
        Reflect.deleteProperty(globalThis, 'navigator');
      }
    }
  });
});

test('ProductImage wires useSyncExternalStore and records failures only when srcSet is inactive', () => {
  const source = fs.readFileSync(
    path.join(webSrc, 'components/elementary/ProductImage.tsx'),
    'utf8'
  );
  assert.match(source, /useSyncExternalStore\(/);
  assert.equal(
    (source.match(/rememberFailedProductImageUrl\(current\)/g) ?? []).length,
    2,
    'Both mount-effect and onError failure paths must record the failed URL'
  );
  assert.match(
    source,
    /if\s*\(safeSrcSet\)\s*\{\s*setSrcSetFailedFor\(current\);\s*\}\s*else\s*\{\s*rememberFailedProductImageUrl\(current\);/,
    'srcSet retry must happen before caching the original URL as dead'
  );
});

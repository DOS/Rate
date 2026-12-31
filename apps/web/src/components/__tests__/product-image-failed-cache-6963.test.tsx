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
  resolveScopedLoadedProductImageUrl,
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

test('already-loaded sibling instance keeps its URL when another instance records a transient failure', () => {
  withSimulatedBrowser(() => {
    const primaryUrl = 'https://cdn.example.com/healthy-primary.jpg';
    const backupUrl = 'https://cdn.example.com/healthy-backup.jpg';
    const replacementUrl = 'https://cdn.example.com/replacement.jpg';
    const candidates = [primaryUrl, backupUrl];
    const t0 = 1_700_000_000_000;

    // Instance A has already loaded primaryUrl; Instance B has not loaded yet.
    const instanceALoadedUrl = primaryUrl;
    const instanceBLoadedUrl = null;
    assert.equal(
      pickClientProductImageCandidate(candidates, [], t0, instanceALoadedUrl),
      primaryUrl
    );
    assert.equal(
      pickClientProductImageCandidate(candidates, [], t0, instanceBLoadedUrl),
      primaryUrl
    );

    // Instance B hits a transient error and records primaryUrl in the shared cache.
    rememberFailedProductImageUrl(primaryUrl, t0);
    assert.equal(hasFailedProductImageUrl(primaryUrl, t0 + 1_000), true);

    // Instance A preserves its already-loaded healthy image.
    assert.equal(
      pickClientProductImageCandidate(
        candidates,
        [],
        t0 + 1_000,
        instanceALoadedUrl
      ),
      primaryUrl
    );

    // Instance B skips straight to the fallback URL.
    assert.equal(
      pickClientProductImageCandidate(
        candidates,
        [primaryUrl],
        t0 + 1_000,
        instanceBLoadedUrl
      ),
      backupUrl
    );
    assert.equal(
      pickClientProductImageCandidate(candidates, [], t0 + 1_000, null),
      backupUrl
    );

    // If primaryUrl fails locally on Instance A, loadedUrl is no longer preserved.
    assert.equal(
      pickClientProductImageCandidate(
        candidates,
        [primaryUrl],
        t0 + 1_000,
        instanceALoadedUrl
      ),
      backupUrl
    );

    // If candidates change and drop loadedUrl, Instance A moves to the new candidates.
    assert.equal(
      pickClientProductImageCandidate(
        [replacementUrl, backupUrl],
        [],
        t0 + 1_000,
        instanceALoadedUrl
      ),
      replacementUrl
    );

    // Once backupUrl is loaded on an instance, TTL expiry of primaryUrl does not swap it back.
    assert.equal(
      pickClientProductImageCandidate(
        candidates,
        [],
        t0 + FAILED_PRODUCT_IMAGE_TTL_MS,
        backupUrl
      ),
      backupUrl
    );
  });
});

test('loaded URL is scoped to requestedSrc so unkeyed src switches never stick to a fallback', () => {
  withSimulatedBrowser(() => {
    const img0 = 'https://cdn.example.com/hero-0.jpg';
    const img1 = 'https://cdn.example.com/hero-1.jpg';
    const t0 = 1_700_000_000_000;

    // Step 1: ProductHeroGallery thumbnail 2 selected (src=img1, no fallbacks) and loaded.
    const thumb2Resolved = resolveProductImageCandidates(img1, []);
    const thumb2Requested =
      thumb2Resolved.safeSrc ?? thumb2Resolved.candidates[0] ?? null;
    const loadedAfterThumb2 = { src: thumb2Requested, url: img1 };
    assert.equal(
      resolveScopedLoadedProductImageUrl(loadedAfterThumb2, thumb2Requested),
      img1
    );

    // Step 2: Thumbnail 1 selected (src=img0, fallbackSrcs=[img1]) on the same unkeyed instance.
    const thumb1Resolved = resolveProductImageCandidates(img0, [img1]);
    const thumb1Requested =
      thumb1Resolved.safeSrc ?? thumb1Resolved.candidates[0] ?? null;
    const scopedLoadedForThumb1 = resolveScopedLoadedProductImageUrl(
      loadedAfterThumb2,
      thumb1Requested
    );
    assert.equal(scopedLoadedForThumb1, null);
    assert.equal(
      pickClientProductImageCandidate(
        thumb1Resolved.candidates,
        [],
        t0,
        scopedLoadedForThumb1
      ),
      img0
    );

    // Step 3: While img0 is loaded for thumb 1, a sibling transient failure keeps img0 intact.
    const loadedAfterThumb1 = { src: thumb1Requested, url: img0 };
    rememberFailedProductImageUrl(img0, t0);
    assert.equal(
      pickClientProductImageCandidate(
        thumb1Resolved.candidates,
        [],
        t0 + 1_000,
        resolveScopedLoadedProductImageUrl(loadedAfterThumb1, thumb1Requested)
      ),
      img0
    );

    // Step 4: When src is null, changing fallbackSrcs[0] also invalidates the previous loaded URL.
    clearFailedProductImageUrls();
    const fallbackOnlyOld = resolveProductImageCandidates(null, [img1]);
    const fallbackOnlyNew = resolveProductImageCandidates(null, [img0, img1]);
    const loadedFallbackOnly = {
      src: fallbackOnlyOld.safeSrc ?? fallbackOnlyOld.candidates[0] ?? null,
      url: img1,
    };
    const nextFallbackReq =
      fallbackOnlyNew.safeSrc ?? fallbackOnlyNew.candidates[0] ?? null;
    assert.equal(
      resolveScopedLoadedProductImageUrl(loadedFallbackOnly, nextFallbackReq),
      null
    );
    assert.equal(
      pickClientProductImageCandidate(
        fallbackOnlyNew.candidates,
        [],
        t0 + 1_000,
        resolveScopedLoadedProductImageUrl(loadedFallbackOnly, nextFallbackReq)
      ),
      img0
    );

    // Guard against matching null requestedSrc.
    assert.equal(
      resolveScopedLoadedProductImageUrl({ src: null, url: img1 }, null),
      null
    );
  });
});

test('ProductImage wires useSyncExternalStore and records failures only when srcSet is inactive', () => {
  const source = fs.readFileSync(
    path.join(webSrc, 'components/elementary/ProductImage.tsx'),
    'utf8'
  );
  assert.match(source, /useSyncExternalStore\(/);
  assert.match(
    source,
    /const \[loaded, setLoaded\] = useState<LoadedProductImageState \| null>\(null\);/
  );
  assert.match(
    source,
    /const requestedSrc = safeSrc \?\? candidates\[0\] \?\? null;/
  );
  assert.match(
    source,
    /const loadedUrl = resolveScopedLoadedProductImageUrl\(loaded, requestedSrc\);/
  );
  assert.match(
    source,
    /pickClientProductImageCandidate\(candidates, failed, undefined, loadedUrl\)/
  );
  assert.match(
    source,
    /if\s*\(el\.naturalWidth > 0\)\s*\{\s*setLoaded\(\(prev\) =>\s*prev\?\.src === requestedSrc && prev\.url === current\s*\?\s*prev\s*:\s*\{ src: requestedSrc, url: current \}\s*\);\s*\}/
  );
  assert.match(source, /\}, \[current, requestedSrc, safeSrcSet\]\);/);
  assert.match(source, /onLoad=\{handleLoad\}/);
  assert.match(source, /imgProps\.onLoad\?\.\(event\);/);
  assert.equal(
    (source.match(/rememberFailedProductImageUrl\(current\)/g) ?? []).length,
    2,
    'Both mount-effect and onError failure paths must record the failed URL'
  );
  assert.match(
    source,
    /if\s*\(safeSrcSet\)\s*\{\s*setSrcSetFailedFor\(current\);\s*(?:setLoaded[^;]*;\s*)?\}\s*else\s*\{\s*rememberFailedProductImageUrl\(current\);/,
    'srcSet retry must happen before caching the original URL as dead'
  );
});

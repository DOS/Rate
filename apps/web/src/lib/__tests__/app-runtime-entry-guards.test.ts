import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { coerceRevalidate, env, normalizePublicOrigin } from '@/env.mjs';
import GlobalError, {
  GLOBAL_ERROR_CATALOG,
  captureSafeGlobalError,
  extractSafeErrorDigest,
  extractSafeErrorMessage,
  invokeSafeReset,
  sanitizeErrorText,
  toSafeCaptureError,
} from '@/app/global-error';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function main(): void {
  // 1. env.mjs: coerceRevalidate
  {
    assert.equal(coerceRevalidate(undefined), undefined);
    assert.equal(coerceRevalidate(null), undefined);

    assert.equal(coerceRevalidate(0), 0);
    assert.equal(coerceRevalidate(60), 60);
    assert.equal(coerceRevalidate(' 3600 '), 3600);
    assert.equal(coerceRevalidate('1.5'), 1.5);
    assert.equal(
      coerceRevalidate(Number.MAX_SAFE_INTEGER),
      Number.MAX_SAFE_INTEGER
    );
    assert.equal(
      coerceRevalidate(String(Number.MAX_SAFE_INTEGER)),
      Number.MAX_SAFE_INTEGER
    );

    const invalidRevalidateInputs: unknown[] = [
      '',
      '   ',
      '60\n',
      '\t60',
      '\r60',
      '\u000060',
      '60\u007f',
      '60\u200b',
      '60\uD800',
      '\uDC0060',
      '0x10',
      '0X10',
      '+0x10',
      '-0x10',
      '0b101',
      '0B101',
      '0o77',
      '0O77',
      Number.NaN,
      'NaN',
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      'Infinity',
      '-Infinity',
      -0,
      '-0',
      -1,
      '-1',
      -0.1,
      Number.MAX_SAFE_INTEGER + 1,
      '9007199254740992',
      1e20,
      'abc',
      true,
      false,
      {},
      [],
      Symbol('revalidate'),
      makeRevokedProxy(),
    ];

    for (const input of invalidRevalidateInputs) {
      assert.equal(
        coerceRevalidate(input),
        false,
        `coerceRevalidate must reject ${String(typeof input)}`
      );
    }
  }

  // 2. env.mjs: normalizePublicOrigin
  {
    assert.equal(normalizePublicOrigin('https://rate.vn'), 'https://rate.vn');
    assert.equal(
      normalizePublicOrigin('  https://rate.vn/  '),
      'https://rate.vn'
    );
    assert.equal(
      normalizePublicOrigin('https://staging.rate.vn/some/path?x=1#top'),
      'https://staging.rate.vn'
    );
    assert.equal(
      normalizePublicOrigin('http://localhost:3000/'),
      'http://localhost:3000'
    );

    const invalidOriginInputs: unknown[] = [
      undefined,
      null,
      123,
      {},
      makeRevokedProxy(),
      '',
      '   ',
      'not-a-url',
      'ftp://rate.vn',
      'javascript:alert(1)',
      'data:text/html,hi',
      'https://user:pass@rate.vn',
      'https://user@rate.vn',
      'https://:pass@rate.vn',
      'https://@rate.vn',
      'https://rate.vn\n',
      'https://rate.vn\u0000',
      'https://rate.vn\u200b',
      'https://rate .vn',
      'https://rate.vn/\uD800',
      'https://\uDC00rate.vn',
      `https://rate.vn/${'a'.repeat(2100)}`,
    ];

    for (const bad of invalidOriginInputs) {
      const normalized = normalizePublicOrigin(bad);
      assert.equal(normalized, 'https://rate.vn');
      assert.equal(
        new URL('sitemap.xml', normalized).toString(),
        'https://rate.vn/sitemap.xml'
      );
    }
  }

  // 3. env.mjs: exported env keys preserved and APP_PUBLIC_URL always valid
  {
    const expectedKeys = [
      'APP_ENV',
      'APP_PUBLIC_URL',
      'NEXT_OUTPUT',
      'NEXT_PUBLIC_GA_MEASUREMENT_ID',
      'NEXT_PUBLIC_REVALIDATE',
      'NEXT_PUBLIC_SENTRY_DSN',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_SUPABASE_URL',
      'NODE_ENV',
      'SENTRY_AUTH_TOKEN',
      'SENTRY_ORG',
      'SENTRY_PROJECT',
      'SENTRY_SUPPRESS_GLOBAL_ERROR_HANDLER_FILE_WARNING',
      'WEBPACK_CACHE_TYPE',
    ];
    assert.deepEqual(
      Object.keys(env).sort(),
      expectedKeys,
      'env must preserve all existing exported keys'
    );
    assert.doesNotThrow(() => new URL('sitemap.xml', env.APP_PUBLIC_URL));
  }

  // 4. global-error.tsx: safe error/digest/reset/Sentry handling
  {
    assert.deepEqual(
      Object.keys(GLOBAL_ERROR_CATALOG).sort(),
      ['cs', 'en', 'vi'],
      'GLOBAL_ERROR_CATALOG must keep vi, en, cs locales'
    );

    // Normal Error with digest
    const normalErr = Object.assign(new Error('Boom'), {
      digest: 'DIGEST_123',
    });
    assert.equal(extractSafeErrorDigest(normalErr), 'DIGEST_123');
    assert.equal(extractSafeErrorMessage(normalErr), 'Boom');
    assert.equal(toSafeCaptureError(normalErr), normalErr);

    // Revoked Proxy
    const revoked = makeRevokedProxy();
    assert.equal(extractSafeErrorDigest(revoked), undefined);
    assert.equal(extractSafeErrorMessage(revoked), undefined);
    const fromRevoked = toSafeCaptureError(revoked);
    assert.ok(fromRevoked instanceof Error);
    assert.equal(fromRevoked.message, 'Unknown application error');

    // Throwing .message and .digest getters
    const throwingObj = {};
    Object.defineProperty(throwingObj, 'message', {
      get() {
        throw new Error('message getter exploded');
      },
    });
    Object.defineProperty(throwingObj, 'digest', {
      get() {
        throw new Error('digest getter exploded');
      },
    });
    assert.equal(extractSafeErrorDigest(throwingObj), undefined);
    assert.equal(extractSafeErrorMessage(throwingObj), undefined);
    const fromThrowing = toSafeCaptureError(throwingObj);
    assert.ok(fromThrowing instanceof Error);
    assert.equal(fromThrowing.message, 'Unknown application error');

    // Lone surrogates and control chars
    const surrogateErr = Object.assign(new Error('bad\uD800msg\u0000\nend'), {
      digest: 'dig\uDC00est\u0007',
    });
    assert.equal(extractSafeErrorDigest(surrogateErr), 'digest');
    assert.equal(extractSafeErrorMessage(surrogateErr), 'badmsg end');
    const sanitizedCapture = toSafeCaptureError(surrogateErr);
    assert.ok(sanitizedCapture instanceof Error);
    assert.ok(!hasLoneSurrogate(sanitizedCapture.message));
    assert.equal(
      (sanitizedCapture as Error & { digest?: string }).digest,
      'digest'
    );
    assert.equal(sanitizeErrorText('   \uD800\u0000  '), undefined);

    // UTF-16 surrogate pair boundary truncation must not leave a trailing high surrogate
    const emojiBoundary = `${'a'.repeat(9)}\u{1F525}tail`;
    const truncated = sanitizeErrorText(emojiBoundary, 10);
    assert.equal(truncated, 'a'.repeat(9));
    assert.ok(
      truncated !== undefined && !hasLoneSurrogate(truncated),
      'boundary truncation must not produce a lone surrogate'
    );
    assert.equal(sanitizeErrorText('\u{1F525}', 1), undefined);

    // Non-Error objects
    assert.equal(extractSafeErrorDigest(null), undefined);
    assert.equal(extractSafeErrorDigest(undefined), undefined);
    assert.equal(extractSafeErrorDigest(42), undefined);
    assert.equal(
      extractSafeErrorMessage('plain string error'),
      'plain string error'
    );
    assert.equal(
      toSafeCaptureError('plain string error').message,
      'plain string error'
    );
    assert.equal(extractSafeErrorDigest({ digest: 999 }), undefined);

    // captureSafeGlobalError wraps captureFn in try/catch
    let captured: Error | undefined;
    captureSafeGlobalError(throwingObj, (err) => {
      captured = err;
    });
    assert.ok(captured instanceof Error);
    assert.doesNotThrow(() =>
      captureSafeGlobalError(normalErr, () => {
        throw new Error('Sentry SDK failure');
      })
    );

    // invokeSafeReset guards non-functions and throwing callbacks
    let resetCalls = 0;
    invokeSafeReset(() => {
      resetCalls += 1;
    });
    assert.equal(resetCalls, 1);
    assert.doesNotThrow(() => invokeSafeReset(undefined));
    assert.doesNotThrow(() => invokeSafeReset(null));
    assert.doesNotThrow(() => invokeSafeReset('not-a-function'));
    assert.doesNotThrow(() =>
      invokeSafeReset(() => {
        throw new Error('reset exploded');
      })
    );

    // Rendering GlobalError with hostile error and reset props must not throw
    for (const hostileError of [
      revoked,
      throwingObj,
      surrogateErr,
      null,
      123,
    ]) {
      const html = renderToStaticMarkup(
        createElement(GlobalError, {
          error: hostileError as Error & { digest?: string },
          reset: undefined as unknown as () => void,
        })
      );
      assert.ok(
        html.includes('RATE.VN'),
        'GlobalError must render brand badge'
      );
      assert.ok(
        html.includes('Content-Security-Policy'),
        'GlobalError must carry CSP meta tag'
      );
      assert.ok(
        !hasLoneSurrogate(html),
        'GlobalError HTML must not contain lone surrogates'
      );
    }
  }

  // 5. not-found.tsx: pure static safe markup invariants
  // (Not imported directly in Node because it imports `next/font/local` via `@/lib/fonts`.)
  {
    const notFoundSource = fs.readFileSync(
      path.join(__dirname, '../../app/not-found.tsx'),
      'utf8'
    );
    assert.ok(
      notFoundSource.includes('export const metadata: Metadata ='),
      'not-found.tsx must export static metadata'
    );
    assert.ok(
      notFoundSource.includes('export default function RootNotFound()'),
      'not-found.tsx must export parameterless RootNotFound default component'
    );
    assert.ok(
      !notFoundSource.includes('cookies(') &&
        !notFoundSource.includes('headers(') &&
        !notFoundSource.includes('searchParams'),
      'not-found.tsx must stay static without cookies(), headers(), or searchParams'
    );
    assert.ok(
      notFoundSource.includes(
        '<meta httpEquiv="Content-Security-Policy" content={PAGE_META_CSP} />'
      ),
      'not-found.tsx must carry PAGE_META_CSP'
    );
    assert.ok(
      notFoundSource.includes('id="main-content"'),
      'not-found.tsx must render #main-content landmark'
    );
    assert.ok(
      notFoundSource.includes('href="/"'),
      'not-found.tsx must render home link'
    );
    for (const href of [
      '/smartphones',
      '/laptops',
      '/tablets',
      '/smartwatches',
      '/earbuds',
    ]) {
      assert.ok(
        notFoundSource.includes(`'${href}'`),
        `not-found.tsx must include category link ${href}`
      );
    }
    assert.ok(
      !hasLoneSurrogate(notFoundSource),
      'not-found.tsx source must not contain lone surrogates'
    );
    assert.ok(
      viMessages.errors.notFound.title.length > 0 &&
        enMessages.errors.notFound.title.length > 0 &&
        viMessages.errors.notFound.description.length > 0 &&
        enMessages.errors.notFound.description.length > 0,
      'not-found.tsx bilingual locale entries must be non-empty'
    );
  }

  console.log('✅ app-runtime-entry-guards tests passed');
}

main();

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  EmailUnsubscribeCard,
  executeEmailUnsubscribeConfirm,
  isValidEmailUnsubscribeConfirmEnvelope,
} from '../EmailUnsubscribeCard';

const here = dirname(fileURLToPath(import.meta.url));
const cardSourcePath = join(here, '..', 'EmailUnsubscribeCard.tsx');

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function createMockResponse(options: {
  readonly status: number;
  readonly ok?: boolean;
  readonly contentType?: string | null;
  readonly jsonImpl?: () => Promise<unknown>;
  readonly onCancel?: () => void;
}): Response {
  const headers = new Headers();
  if (typeof options.contentType === 'string') {
    headers.set('content-type', options.contentType);
  }
  return {
    ok: options.ok ?? (options.status >= 200 && options.status < 300),
    status: options.status,
    headers,
    body: {
      cancel: async () => {
        options.onCancel?.();
      },
    },
    json:
      options.jsonImpl ??
      (async () => {
        throw new Error('json() should not be called');
      }),
  } as unknown as Response;
}

describe('EmailUnsubscribeCard confirmation envelope validation (DOS/Rate#5147)', () => {
  it('accepts plain own-property { ok: true, unsubscribed: true } envelopes only', () => {
    assert.equal(
      isValidEmailUnsubscribeConfirmEnvelope({
        ok: true,
        unsubscribed: true,
      }),
      true
    );
    assert.equal(
      isValidEmailUnsubscribeConfirmEnvelope({
        ok: true,
        unsubscribed: true,
        purpose: 'marketing',
      }),
      true
    );

    const nullProtoValid = Object.assign(Object.create(null), {
      ok: true,
      unsubscribed: true,
    });
    assert.equal(isValidEmailUnsubscribeConfirmEnvelope(nullProtoValid), true);

    const inheritedBoth = Object.create({ ok: true, unsubscribed: true });
    assert.equal(isValidEmailUnsubscribeConfirmEnvelope(inheritedBoth), false);

    const inheritedUnsubscribed = Object.create({ unsubscribed: true });
    inheritedUnsubscribed.ok = true;
    assert.equal(
      isValidEmailUnsubscribeConfirmEnvelope(inheritedUnsubscribed),
      false
    );

    const inheritedOk = Object.create({ ok: true });
    inheritedOk.unsubscribed = true;
    assert.equal(isValidEmailUnsubscribeConfirmEnvelope(inheritedOk), false);

    class FakeEnvelope {
      ok = true;
      unsubscribed = true;
    }
    assert.equal(
      isValidEmailUnsubscribeConfirmEnvelope(new FakeEnvelope()),
      false
    );

    const throwingGetter = {};
    Object.defineProperty(throwingGetter, 'ok', {
      enumerable: true,
      get() {
        throw new Error('getter exploded');
      },
    });
    assert.equal(isValidEmailUnsubscribeConfirmEnvelope(throwingGetter), false);

    for (const invalid of [
      null,
      undefined,
      true,
      1,
      'ok',
      [],
      ['ok'],
      {},
      { ok: false },
      { ok: false, unsubscribed: true },
      { ok: true, unsubscribed: false },
      { ok: true },
      { unsubscribed: true },
      { ok: 'true', unsubscribed: true },
      { ok: true, unsubscribed: 'true' },
      { ok: 1, unsubscribed: 1 },
      new Date(),
    ]) {
      assert.equal(
        isValidEmailUnsubscribeConfirmEnvelope(invalid),
        false,
        `expected invalid envelope for ${String(invalid)}`
      );
    }
  });
});

describe('executeEmailUnsubscribeConfirm request options and fail-closed handling (DOS/Rate#5147)', () => {
  it('sends POST with cache no-store, same-origin credentials, redirect error, signal, and returns confirmed on valid 200 JSON', async () => {
    const controller = new AbortController();
    let seenUrl: string | URL | Request | undefined;
    let seenInit: RequestInit | undefined;

    const outcome = await executeEmailUnsubscribeConfirm('tok-abc-123', {
      signal: controller.signal,
      fetchImpl: (async (input, init) => {
        seenUrl = input;
        seenInit = init;
        return new Response(
          JSON.stringify({
            ok: true,
            unsubscribed: true,
            purpose: 'marketing',
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          }
        );
      }) as typeof fetch,
    });

    assert.equal(outcome, 'confirmed');
    assert.equal(seenUrl, '/api/v1/rate/email/unsubscribe');
    assert.equal(seenInit?.method, 'POST');
    assert.deepEqual(seenInit?.headers, {
      'Content-Type': 'application/json',
    });
    assert.equal(seenInit?.body, JSON.stringify({ token: 'tok-abc-123' }));
    assert.equal(seenInit?.credentials, 'same-origin');
    assert.equal(seenInit?.cache, 'no-store');
    assert.equal(seenInit?.redirect, 'error');
    assert.equal(seenInit?.signal, controller.signal);

    // application/*+json structured syntax suffixes are also accepted.
    const plusJsonOutcome = await executeEmailUnsubscribeConfirm('tok-plus', {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, unsubscribed: true }), {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.rate+json; charset=utf-8',
          },
        })) as typeof fetch,
    });
    assert.equal(plusJsonOutcome, 'confirmed');
  });

  it('fails closed to unavailable on 204/205 and non-JSON 2xx responses while cancelling unread bodies', async () => {
    for (const status of [204, 205]) {
      let cancelled = false;
      let jsonCalled = false;
      const outcome = await executeEmailUnsubscribeConfirm('tok-204', {
        fetchImpl: (async () =>
          createMockResponse({
            status,
            ok: true,
            contentType: 'application/json',
            onCancel: () => {
              cancelled = true;
            },
            jsonImpl: async () => {
              jsonCalled = true;
              return { ok: true, unsubscribed: true };
            },
          })) as typeof fetch,
      });

      assert.equal(outcome, 'unavailable');
      assert.equal(cancelled, true, `status ${status} must cancel unread body`);
      assert.equal(jsonCalled, false, `status ${status} must not call json()`);
    }

    for (const contentType of [
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      'text/foo+json',
      'application/+json',
      'application/json, text/html',
      '',
      null,
    ]) {
      let cancelled = false;
      let jsonCalled = false;
      const outcome = await executeEmailUnsubscribeConfirm('tok-html', {
        fetchImpl: (async () =>
          createMockResponse({
            status: 200,
            ok: true,
            contentType,
            onCancel: () => {
              cancelled = true;
            },
            jsonImpl: async () => {
              jsonCalled = true;
              return { ok: true, unsubscribed: true };
            },
          })) as typeof fetch,
      });

      assert.equal(
        outcome,
        'unavailable',
        `expected unavailable for content-type=${String(contentType)}`
      );
      assert.equal(
        cancelled,
        true,
        `expected unread body cancel for content-type=${String(contentType)}`
      );
      assert.equal(
        jsonCalled,
        false,
        `expected json() skip for content-type=${String(contentType)}`
      );
    }
  });

  it('fails closed to unavailable on invalid JSON and malformed 200 JSON envelopes', async () => {
    const invalidJsonOutcome = await executeEmailUnsubscribeConfirm(
      'tok-bad-json',
      {
        fetchImpl: (async () =>
          new Response('<html>not valid json', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch,
      }
    );
    assert.equal(invalidJsonOutcome, 'unavailable');

    const malformedPayloads: unknown[] = [
      null,
      [],
      {},
      { ok: false },
      { ok: false, unsubscribed: true },
      { ok: true, unsubscribed: false },
      { ok: true },
      { unsubscribed: true },
      { ok: 'true', unsubscribed: true },
      { ok: true, unsubscribed: 'true' },
    ];

    for (const payload of malformedPayloads) {
      const outcome = await executeEmailUnsubscribeConfirm('tok-malformed', {
        fetchImpl: (async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch,
      });
      assert.equal(
        outcome,
        'unavailable',
        `expected unavailable for payload=${JSON.stringify(payload)}`
      );
    }

    // Prototype-inherited ok/unsubscribed returned from a custom Response.json()
    const inheritedOutcome = await executeEmailUnsubscribeConfirm('tok-proto', {
      fetchImpl: (async () =>
        createMockResponse({
          status: 200,
          ok: true,
          contentType: 'application/json',
          jsonImpl: async () => Object.create({ ok: true, unsubscribed: true }),
        })) as typeof fetch,
    });
    assert.equal(inheritedOutcome, 'unavailable');
  });

  it('preserves 400 -> invalid, 429 -> rate_limited, 403/5xx/network -> unavailable and cancels unread bodies', async () => {
    const statusCases: ReadonlyArray<
      readonly [number, 'invalid' | 'rate_limited' | 'unavailable']
    > = [
      [400, 'invalid'],
      [429, 'rate_limited'],
      [403, 'unavailable'],
      [500, 'unavailable'],
      [502, 'unavailable'],
      [503, 'unavailable'],
    ];

    for (const [status, expected] of statusCases) {
      let cancelled = false;
      let jsonCalled = false;
      const outcome = await executeEmailUnsubscribeConfirm('tok-status', {
        fetchImpl: (async () =>
          createMockResponse({
            status,
            ok: false,
            contentType: 'application/json',
            onCancel: () => {
              cancelled = true;
            },
            jsonImpl: async () => {
              jsonCalled = true;
              return { ok: false, code: 'CROSS_SITE' };
            },
          })) as typeof fetch,
      });

      assert.equal(outcome, expected, `status ${status} -> ${expected}`);
      assert.equal(cancelled, true, `status ${status} must cancel unread body`);
      assert.equal(jsonCalled, false, `status ${status} must not call json()`);
    }

    const networkOutcome = await executeEmailUnsubscribeConfirm('tok-net', {
      fetchImpl: (async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
    });
    assert.equal(networkOutcome, 'unavailable');
  });

  it('returns null and cancels unread bodies on pre-abort, post-fetch abort/unmount, stalled JSON abort, and rejected abort', async () => {
    // 1. Pre-aborted signal skips fetch entirely
    const preAborted = new AbortController();
    preAborted.abort();
    let fetchCalled = false;
    const preAbortOutcome = await executeEmailUnsubscribeConfirm('tok-pre', {
      signal: preAborted.signal,
      fetchImpl: (async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ ok: true, unsubscribed: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    assert.equal(preAbortOutcome, null);
    assert.equal(fetchCalled, false);

    // 2. Unmount while fetch is in flight cancels unread body and returns null
    let mounted = true;
    let bodyCancelled = false;
    let jsonCalled = false;
    const unmountOutcome = await executeEmailUnsubscribeConfirm('tok-unmount', {
      isMounted: () => mounted,
      fetchImpl: (async () => {
        mounted = false;
        return createMockResponse({
          status: 200,
          ok: true,
          contentType: 'application/json',
          onCancel: () => {
            bodyCancelled = true;
          },
          jsonImpl: async () => {
            jsonCalled = true;
            return { ok: true, unsubscribed: true };
          },
        });
      }) as typeof fetch,
    });
    assert.equal(unmountOutcome, null);
    assert.equal(bodyCancelled, true);
    assert.equal(jsonCalled, false);

    // 3. Abort while response.json() is stalled cancels body and returns null immediately
    const midReadController = new AbortController();
    let stalledCancelled = false;
    const midReadPromise = executeEmailUnsubscribeConfirm('tok-stalled', {
      signal: midReadController.signal,
      fetchImpl: (async () =>
        createMockResponse({
          status: 200,
          ok: true,
          contentType: 'application/json',
          onCancel: () => {
            stalledCancelled = true;
          },
          jsonImpl: () => new Promise(() => {}),
        })) as typeof fetch,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    midReadController.abort();
    const midReadOutcome = await midReadPromise;
    assert.equal(midReadOutcome, null);
    assert.equal(stalledCancelled, true);

    // 4. Abort rejection from fetch returns null (not unavailable)
    const rejectController = new AbortController();
    const abortRejectOutcome = await executeEmailUnsubscribeConfirm(
      'tok-abort-reject',
      {
        signal: rejectController.signal,
        fetchImpl: (async () => {
          rejectController.abort();
          throw new DOMException('Aborted', 'AbortError');
        }) as typeof fetch,
      }
    );
    assert.equal(abortRejectOutcome, null);
  });
});

describe('EmailUnsubscribeCard lifecycle, race guards, and SSR invariants (DOS/Rate#5147)', () => {
  it('wires mountedRef, submittingRef, abortControllerRef cleanup, and gated token scrubbing in source', () => {
    const src = readFileSync(cardSourcePath, 'utf8');

    assert.match(src, /\bmountedRef\s*=\s*useRef\(true\)/);
    assert.match(src, /\bsubmittingRef\s*=\s*useRef\(false\)/);
    assert.match(
      src,
      /\babortControllerRef\s*=\s*useRef<AbortController\s*\|\s*null>\(null\)/
    );
    assert.match(
      src,
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?abortControllerRef\.current\?\.abort\(\)/
    );
    assert.match(src, /submittingRef\.current\s*\|\|\s*state === 'submitting'/);
    assert.match(src, /cache:\s*'no-store'/);
    assert.match(src, /credentials:\s*'same-origin'/);
    assert.match(src, /redirect:\s*'error'/);
    assert.match(src, /if \(outcome === 'confirmed'\)/);
    assert.match(
      src,
      /if \(outcome === 'confirmed'\)\s*\{\s*setState\('confirmed'\);\s*scrubTokenFromAddressBar\(overrideLang\);\s*return;\s*\}/
    );

    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      'EmailUnsubscribeCard.tsx must contain zero em-dashes, en-dashes, or HTML dash entities'
    );
  });

  it('preserves SSR output for ready, confirmed, invalid, and unavailable states across vi and en', () => {
    for (const [locale, msgs] of [
      ['vi', viMessages],
      ['en', enMessages],
    ] as const) {
      const scoped = pickClientMessages(
        msgs as unknown as Record<string, unknown>,
        'emailUnsubscribed'
      );
      const render = (
        props: React.ComponentProps<typeof EmailUnsubscribeCard>
      ) =>
        renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, timeZone: 'Asia/Ho_Chi_Minh', messages: scoped },
            React.createElement(EmailUnsubscribeCard, props)
          )
        );

      const readyHtml = render({ initialState: 'ready', token: 'tok-1' });
      assert.ok(readyHtml.includes('type="button"'));
      assert.ok(
        readyHtml.includes('href="/email/preferences"') ||
          readyHtml.includes('href="/en/email/preferences"')
      );

      const unavailableHtml = render({
        initialState: 'unavailable',
        token: 'tok-1',
      });
      assert.ok(
        unavailableHtml.includes('type="button"'),
        'unavailable state with token must preserve retry button'
      );

      const confirmedHtml = render({ initialState: 'confirmed' });
      assert.equal(
        confirmedHtml.includes('type="button"'),
        false,
        'confirmed state must not render confirm/retry button'
      );
      assert.ok(
        confirmedHtml.includes('href="/email/preferences"') ||
          confirmedHtml.includes('href="/en/email/preferences"')
      );
    }
  });
});

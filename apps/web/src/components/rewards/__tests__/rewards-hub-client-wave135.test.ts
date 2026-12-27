import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  getDefaultQuestCatalog,
  getDefaultSpendUtilities,
  getRankPerksTable,
  type RewardsHubSummary,
} from '../../../lib/rewards-hub-shared';
import RewardsHubClient, {
  fetchRewardsHubSummaryUpdate,
  isRewardsHubJsonContentType,
  mergeRewardsHubSummaryUpdate,
  parseRewardsHubSummaryResponse,
} from '../RewardsHubClient';

const here = path.dirname(fileURLToPath(import.meta.url));
const componentSourcePath = path.join(here, '..', 'RewardsHubClient.tsx');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function buildAnonymousSummary(): RewardsHubSummary {
  return {
    ok: true,
    liveSchema: false,
    authenticated: false,
    account: null,
    epoch: {
      epochNumber: 49,
      poolRate: 50000,
      status: 'open',
      startsAt: null,
      endsAt: null,
      fixedCap: true,
    },
    quests: getDefaultQuestCatalog(),
    ledger: [],
    rankPerks: getRankPerksTable(),
    spendUtilities: getDefaultSpendUtilities(),
  };
}

function buildAuthenticatedSummary(): RewardsHubSummary {
  const baseQuests = getDefaultQuestCatalog();
  return {
    ok: true,
    liveSchema: true,
    authenticated: true,
    account: {
      rankTier: 'gold',
      level: 14,
      trustXp: 4280,
      nextLevelXp: 5000,
      energyCurrent: 14,
      energyMax: 20,
      energyResetsAtUtc: '00:00',
      rateAvailable: 320,
      rateLocked: 20,
      rateTotal: 340,
    },
    epoch: {
      epochNumber: 50,
      poolRate: 60000,
      status: 'open',
      startsAt: '2026-12-01T00:00:00.000Z',
      endsAt: '2026-12-08T00:00:00.000Z',
      fixedCap: true,
    },
    quests: baseQuests.map((q) =>
      q.code === 'extension_price_obs_10'
        ? { ...q, progress: 7, status: 'active' }
        : q
    ),
    ledger: [
      {
        id: 'led-1',
        createdAt: '2026-12-10T02:15:00.000Z',
        description: 'Super Upvote from @lan.anh',
        entryType: 'super_upvote',
        deltaRate: 4.75,
        balanceAfter: 340,
      },
      {
        id: 'led-2',
        createdAt: '2026-12-08T10:00:00.000Z',
        description: 'Bounty escrow',
        entryType: 'bounty',
        deltaRate: -20,
        balanceAfter: null,
      },
    ],
    rankPerks: getRankPerksTable(),
    spendUtilities: getDefaultSpendUtilities(),
  };
}

function createMockResponse(options: {
  readonly status: number;
  readonly ok?: boolean;
  readonly contentType?: string | null;
  readonly omitHeaders?: boolean;
  readonly headersThrow?: boolean;
  readonly jsonImpl?: () => unknown;
  readonly omitJson?: boolean;
  readonly onCancel?: () => unknown;
}): Response {
  const headers = options.omitHeaders
    ? undefined
    : options.headersThrow
      ? ({
          get: () => {
            throw new Error('headers read failure');
          },
        } as unknown as Headers)
      : ({
          get: (name: string) =>
            name.toLowerCase() === 'content-type'
              ? (options.contentType ?? null)
              : null,
        } as unknown as Headers);

  const res: Record<string, unknown> = {
    ok: options.ok ?? (options.status >= 200 && options.status < 300),
    status: options.status,
    headers,
    body: {
      cancel: () => {
        if (options.onCancel) {
          return options.onCancel();
        }
        return Promise.resolve();
      },
    },
  };

  if (!options.omitJson) {
    res.json =
      options.jsonImpl ??
      (async () => {
        throw new Error('json() should not be called');
      });
  }

  return res as unknown as Response;
}

describe('isRewardsHubJsonContentType (DOS/Rate#5201)', () => {
  it('accepts application/json and application/*+json with optional parameters', () => {
    for (const contentType of [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON; charset=UTF-8',
      'application/problem+json',
      'application/vnd.rate+json; charset=utf-8',
    ]) {
      assert.equal(
        isRewardsHubJsonContentType(
          createMockResponse({ status: 200, contentType })
        ),
        true,
        `expected JSON content-type to be accepted: ${contentType}`
      );
    }
  });

  it('rejects non-JSON, comma-joined, malformed, missing, oversized, and throwing headers', () => {
    for (const contentType of [
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      'text/foo+json',
      'application/+json',
      'application/octet-stream',
      'application/json, text/html',
      'application/json; charset=utf-8, text/html',
      'application/json\r\nX-Injected: 1',
      'application/json; a=\uD800',
      `application/json; p=${'a'.repeat(520)}`,
      '',
      null,
    ]) {
      assert.equal(
        isRewardsHubJsonContentType(
          createMockResponse({ status: 200, contentType })
        ),
        false,
        `expected content-type to be rejected: ${String(contentType)}`
      );
    }

    assert.equal(
      isRewardsHubJsonContentType(
        createMockResponse({ status: 200, omitHeaders: true })
      ),
      false
    );
    assert.equal(
      isRewardsHubJsonContentType(
        createMockResponse({ status: 200, headersThrow: true })
      ),
      false
    );
    assert.equal(isRewardsHubJsonContentType(null), false);
    assert.equal(isRewardsHubJsonContentType(undefined), false);
  });
});

describe('parseRewardsHubSummaryResponse (DOS/Rate#5201)', () => {
  it('rejects 204 and 205 responses before parsing JSON and cancels unread bodies', async () => {
    for (const status of [204, 205]) {
      let cancelCount = 0;
      let jsonCalled = false;
      const res = createMockResponse({
        status,
        ok: true,
        contentType: 'application/json',
        onCancel: () => {
          cancelCount += 1;
          return Promise.resolve();
        },
        jsonImpl: async () => {
          jsonCalled = true;
          return { ok: true };
        },
      });

      const parsed = await parseRewardsHubSummaryResponse(res);
      assert.equal(parsed, null, `status ${status} must return null`);
      assert.equal(jsonCalled, false, `status ${status} must not call json()`);
      assert.equal(cancelCount, 1, `status ${status} must cancel unread body`);
    }
  });

  it('rejects non-2xx and out-of-range status responses and cancels unread bodies', async () => {
    for (const entry of [
      { status: 400, ok: false },
      { status: 401, ok: false },
      { status: 403, ok: false },
      { status: 404, ok: false },
      { status: 500, ok: false },
      { status: 503, ok: false },
      { status: 302, ok: true },
      { status: 199, ok: true },
      { status: 200.5, ok: true },
      { status: Number.NaN, ok: true },
    ]) {
      let cancelCount = 0;
      let jsonCalled = false;
      const res = createMockResponse({
        status: entry.status,
        ok: entry.ok,
        contentType: 'application/json',
        onCancel: () => {
          cancelCount += 1;
          return Promise.resolve();
        },
        jsonImpl: async () => {
          jsonCalled = true;
          return { ok: true };
        },
      });

      const parsed = await parseRewardsHubSummaryResponse(res);
      assert.equal(parsed, null);
      assert.equal(jsonCalled, false);
      assert.equal(cancelCount, 1);
    }
  });

  it('rejects non-JSON Content-Type before reading JSON and cancels unread bodies', async () => {
    for (const contentType of [
      'text/html; charset=utf-8',
      'text/plain',
      'application/octet-stream',
      null,
    ]) {
      let cancelCount = 0;
      let jsonCalled = false;
      const res = createMockResponse({
        status: 200,
        ok: true,
        contentType,
        onCancel: () => {
          cancelCount += 1;
          return Promise.resolve();
        },
        jsonImpl: async () => {
          jsonCalled = true;
          return { ok: true };
        },
      });

      const parsed = await parseRewardsHubSummaryResponse(res);
      assert.equal(parsed, null);
      assert.equal(jsonCalled, false);
      assert.equal(cancelCount, 1);
    }
  });

  it('handles throwing response getters, missing json(), rejecting json(), and throwing cancel()', async () => {
    let cancelCount = 0;
    const throwingStatusRes = {
      get ok() {
        throw new Error('ok getter blew up');
      },
      status: 200,
      headers: { get: () => 'application/json' },
      body: {
        cancel: () => {
          cancelCount += 1;
          return Promise.reject(new Error('cancel rejection'));
        },
      },
    } as unknown as Response;

    assert.equal(await parseRewardsHubSummaryResponse(throwingStatusRes), null);
    assert.equal(cancelCount, 1);

    let omitJsonCancel = 0;
    const missingJsonRes = createMockResponse({
      status: 200,
      contentType: 'application/json',
      omitJson: true,
      onCancel: () => {
        omitJsonCancel += 1;
        throw new Error('sync cancel error');
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(missingJsonRes), null);
    assert.equal(omitJsonCancel, 1);

    let syncThrowCancel = 0;
    const syncThrowJsonRes = createMockResponse({
      status: 200,
      contentType: 'application/json',
      jsonImpl: () => {
        throw new Error('sync json boom');
      },
      onCancel: () => {
        syncThrowCancel += 1;
        return Promise.resolve();
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(syncThrowJsonRes), null);
    assert.equal(syncThrowCancel, 1);

    let rejectJsonCancel = 0;
    const rejectJsonRes = createMockResponse({
      status: 200,
      contentType: 'application/json',
      jsonImpl: () => Promise.reject(new SyntaxError('unexpected token')),
      onCancel: () => {
        rejectJsonCancel += 1;
        return Promise.resolve();
      },
    });
    assert.equal(await parseRewardsHubSummaryResponse(rejectJsonRes), null);
    assert.equal(rejectJsonCancel, 1);
  });

  it('rejects non-plain, revoked-proxy, throwing-getter, and prototype-inherited ok envelopes', async () => {
    const { proxy: revokedProxy, revoke } = Proxy.revocable({ ok: true }, {});
    revoke();

    const throwingOkGetter: Record<string, unknown> = {};
    Object.defineProperty(throwingOkGetter, 'ok', {
      enumerable: true,
      get() {
        throw new Error('getter threw');
      },
    });

    const delegatedOk = Object.create({ ok: true });
    class CustomEnvelope {
      readonly ok = true;
    }

    const adversarialPayloads: unknown[] = [
      null,
      undefined,
      'ok',
      123,
      true,
      [],
      [{ ok: true }],
      new Date(),
      new Map([['ok', true]]),
      new CustomEnvelope(),
      delegatedOk,
      revokedProxy,
      throwingOkGetter,
      {},
      { ok: false },
      { ok: 'true' },
      { ok: 1 },
    ];

    for (const payload of adversarialPayloads) {
      const res = createMockResponse({
        status: 200,
        contentType: 'application/json',
        jsonImpl: async () => payload,
      });
      const parsed = await parseRewardsHubSummaryResponse(res);
      assert.equal(parsed, null);
    }

    // Prototype-polluted Object.prototype.ok must not fool own-property check.
    const proto = Object.prototype as Record<string, unknown>;
    const hadOwnOk = Object.hasOwn(proto, 'ok');
    const prevDescriptor = Object.getOwnPropertyDescriptor(proto, 'ok');
    Object.defineProperty(proto, 'ok', {
      value: true,
      configurable: true,
      writable: true,
      enumerable: false,
    });
    try {
      const res = createMockResponse({
        status: 200,
        contentType: 'application/json',
        jsonImpl: async () => ({ authenticated: true }),
      });
      assert.equal(await parseRewardsHubSummaryResponse(res), null);
    } finally {
      if (hadOwnOk && prevDescriptor) {
        Object.defineProperty(proto, 'ok', prevDescriptor);
      } else {
        delete proto.ok;
      }
    }
  });

  it('accepts valid 200 JSON and +json plain envelopes with own ok: true', async () => {
    const payload = buildAuthenticatedSummary();
    const res = createMockResponse({
      status: 200,
      contentType: 'application/vnd.rate+json; charset=utf-8',
      jsonImpl: async () => payload,
    });

    const parsed = await parseRewardsHubSummaryResponse(res);
    assert.ok(parsed);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.authenticated, true);
  });

  it('cancels unread body and returns null when aborted before or during json()', async () => {
    // 1. Pre-aborted signal
    const preAborted = new AbortController();
    preAborted.abort();
    let preCancel = 0;
    let preJsonCalled = false;
    const preRes = createMockResponse({
      status: 200,
      contentType: 'application/json',
      onCancel: () => {
        preCancel += 1;
        return Promise.resolve();
      },
      jsonImpl: async () => {
        preJsonCalled = true;
        return { ok: true };
      },
    });
    assert.equal(
      await parseRewardsHubSummaryResponse(preRes, {
        signal: preAborted.signal,
      }),
      null
    );
    assert.equal(preJsonCalled, false);
    assert.equal(preCancel, 1);

    // 2. Abort while res.json() is stalled
    const midAbort = new AbortController();
    let midCancel = 0;
    let rejectStalledJson!: (err: Error) => void;
    const midRes = createMockResponse({
      status: 200,
      contentType: 'application/json',
      onCancel: () => {
        midCancel += 1;
        return Promise.resolve();
      },
      jsonImpl: () =>
        new Promise((_resolve, reject) => {
          rejectStalledJson = reject;
        }),
    });

    const pending = parseRewardsHubSummaryResponse(midRes, {
      signal: midAbort.signal,
    });
    midAbort.abort();
    const result = await pending;
    assert.equal(result, null);
    assert.equal(midCancel, 1);
    // Late rejection after abort must not cause unhandled rejection
    rejectStalledJson(new Error('late abort failure'));
    await new Promise((r) => setTimeout(r, 10));

    // 3. Unmounted after json() settles
    let aborted = false;
    const lateRes = createMockResponse({
      status: 200,
      contentType: 'application/json',
      jsonImpl: async () => {
        aborted = true;
        return { ok: true };
      },
    });
    assert.equal(
      await parseRewardsHubSummaryResponse(lateRes, {
        isAborted: () => aborted,
      }),
      null
    );
  });
});

describe('fetchRewardsHubSummaryUpdate unmount and abort races (DOS/Rate#5201)', () => {
  it('passes cache: no-store, same-origin credentials, redirect: error, and signal', async () => {
    const controller = new AbortController();
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    let received: Record<string, unknown> | null = null;

    const authed = buildAuthenticatedSummary();
    const updated = await fetchRewardsHubSummaryUpdate({
      signal: controller.signal,
      isActive: () => true,
      onSummary: (next) => {
        received = next;
      },
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenInit = init;
        return createMockResponse({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          jsonImpl: async () => authed,
        });
      },
    });

    assert.equal(updated, true);
    assert.equal(seenUrl, '/api/v1/rate/rewards/summary');
    assert.equal(seenInit?.method, 'GET');
    assert.equal(seenInit?.credentials, 'same-origin');
    assert.equal(seenInit?.cache, 'no-store');
    assert.equal(seenInit?.redirect, 'error');
    assert.ok(seenInit?.signal instanceof AbortSignal);
    assert.ok(received);
  });

  it('cancels unread body and skips state commit if unmounted while fetch resolves', async () => {
    let mounted = true;
    const controller = new AbortController();
    let cancelCount = 0;
    let jsonCalled = false;
    let onSummaryCalled = false;

    let resolveFetch!: (res: Response) => void;
    const run = fetchRewardsHubSummaryUpdate({
      signal: controller.signal,
      isActive: () => mounted && !controller.signal.aborted,
      onSummary: () => {
        onSummaryCalled = true;
      },
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    });

    mounted = false;
    controller.abort();
    resolveFetch(
      createMockResponse({
        status: 200,
        contentType: 'application/json',
        onCancel: () => {
          cancelCount += 1;
          return Promise.resolve();
        },
        jsonImpl: async () => {
          jsonCalled = true;
          return buildAuthenticatedSummary();
        },
      })
    );

    const updated = await run;
    assert.equal(updated, false);
    assert.equal(cancelCount, 1);
    assert.equal(jsonCalled, false);
    assert.equal(onSummaryCalled, false);
  });

  it('skips state commit when unmounted during json() without throwing', async () => {
    let mounted = true;
    const controller = new AbortController();
    let onSummaryCalled = false;

    const updated = await fetchRewardsHubSummaryUpdate({
      signal: controller.signal,
      isActive: () => mounted,
      onSummary: () => {
        onSummaryCalled = true;
      },
      fetchImpl: async () =>
        createMockResponse({
          status: 200,
          contentType: 'application/json',
          jsonImpl: async () => {
            mounted = false;
            return buildAuthenticatedSummary();
          },
        }),
    });

    assert.equal(updated, false);
    assert.equal(onSummaryCalled, false);
  });

  it('fails closed on network rejection without mutating state', async () => {
    let onSummaryCalled = false;
    const updated = await fetchRewardsHubSummaryUpdate({
      isActive: () => true,
      onSummary: () => {
        onSummaryCalled = true;
      },
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    assert.equal(updated, false);
    assert.equal(onSummaryCalled, false);
  });

  it('wires cache: no-store and mounted/abort guards inside RewardsHubClient useEffect', () => {
    const source = readFileSync(componentSourcePath, 'utf8');
    assert.ok(source.includes("cache: 'no-store'"));
    assert.ok(source.includes("credentials: 'same-origin'"));
    assert.ok(source.includes("redirect: 'error'"));
    assert.ok(source.includes('let mounted = true;'));
    assert.ok(source.includes('mounted = false;'));
    assert.ok(source.includes('controller.abort();'));
    assert.ok(source.includes('cancelUnreadResponseBody'));
  });
});

describe('mergeRewardsHubSummaryUpdate hardening (DOS/Rate#5201)', () => {
  it('rejects non-plain next, non-ok next, revoked proxies, and throwing control getters', () => {
    const prev = buildAuthenticatedSummary();
    const { proxy: revokedNext, revoke } = Proxy.revocable({ ...prev }, {});
    revoke();

    const delegatedNext = Object.create({ ...prev });

    const throwingFlagCases: Record<string, unknown>[] = [];
    for (const key of [
      'ok',
      'degraded',
      'epochDegraded',
      'questsDegraded',
      'liveSchema',
      'authenticated',
    ]) {
      const obj: Record<string, unknown> = { ok: true, authenticated: true };
      Object.defineProperty(obj, key, {
        enumerable: true,
        get() {
          throw new Error(`boom on ${key}`);
        },
      });
      throwingFlagCases.push(obj);
    }

    for (const badNext of [
      null,
      undefined,
      'bad',
      42,
      [],
      new Date(),
      new Map(),
      revokedNext,
      delegatedNext,
      { ...prev, ok: false },
      { ...prev, ok: undefined },
      ...throwingFlagCases,
    ]) {
      assert.equal(
        mergeRewardsHubSummaryUpdate(prev, badNext),
        prev,
        'adversarial next must return prev untouched'
      );
    }

    // Unrelated throwing getter on next must not throw (no blind object spread)
    const nextWithExtraThrowingGetter: Record<string, unknown> = {
      ...prev,
      epoch: { ...prev.epoch, epochNumber: 51, poolRate: 75000 },
    };
    Object.defineProperty(nextWithExtraThrowingGetter, 'unusedEvilGetter', {
      enumerable: true,
      get() {
        throw new Error('must never be read');
      },
    });
    const merged = mergeRewardsHubSummaryUpdate(
      prev,
      nextWithExtraThrowingGetter
    );
    assert.equal(merged.epoch.epochNumber, 51);
    assert.equal(merged.epoch.poolRate, 75000);
  });

  it('validates account fields strictly and preserves prev.account on malformed payloads', () => {
    const prev = buildAuthenticatedSummary();
    const { proxy: revokedAccount, revoke } = Proxy.revocable(
      { ...prev.account! },
      {}
    );
    revoke();

    const throwingLevelAccount: Record<string, unknown> = { ...prev.account! };
    Object.defineProperty(throwingLevelAccount, 'level', {
      enumerable: true,
      get() {
        throw new Error('level getter failed');
      },
    });

    const malformedAccounts: unknown[] = [
      [],
      new Date(),
      Object.create(prev.account!),
      revokedAccount,
      throwingLevelAccount,
      { ...prev.account!, rankTier: 'obsidian' },
      { ...prev.account!, rankTier: '__proto__' },
      { ...prev.account!, level: Number.NaN },
      { ...prev.account!, level: -1 },
      { ...prev.account!, trustXp: Number.POSITIVE_INFINITY },
      { ...prev.account!, nextLevelXp: '5000' },
      { ...prev.account!, energyCurrent: Number.NaN },
      { ...prev.account!, energyMax: -5 },
      { ...prev.account!, rateAvailable: Number.NaN },
      { ...prev.account!, rateLocked: Number.NEGATIVE_INFINITY },
      { ...prev.account!, rateTotal: -10 },
      { ...prev.account!, energyResetsAtUtc: 1234 },
      { ...prev.account!, energyResetsAtUtc: '   ' },
    ];

    for (const badAccount of malformedAccounts) {
      const merged = mergeRewardsHubSummaryUpdate(prev, {
        ...prev,
        account: badAccount,
      });
      assert.equal(
        merged.account,
        prev.account,
        'invalid account payload must preserve prev.account'
      );
    }

    // Valid healthy account with -0 normalizes to +0
    const updated = mergeRewardsHubSummaryUpdate(prev, {
      ...prev,
      account: {
        ...prev.account!,
        level: 15,
        rateLocked: -0,
      },
    });
    assert.equal(updated.account?.level, 15);
    assert.equal(Object.is(updated.account?.rateLocked, 0), true);

    // Explicit null on healthy sign-out clears account
    const signedOut = mergeRewardsHubSummaryUpdate(prev, {
      ...prev,
      authenticated: false,
      account: null,
    });
    assert.equal(signedOut.authenticated, false);
    assert.equal(signedOut.account, null);

    // Explicit null on degraded payload preserves prev.account
    const degradedNullAccount = mergeRewardsHubSummaryUpdate(prev, {
      ...prev,
      degraded: true,
      authenticated: true,
      account: null,
    });
    assert.equal(degradedNullAccount.account, prev.account);
  });

  it('validates epoch fields strictly and preserves prev.epoch on malformed payloads', () => {
    const prev = buildAuthenticatedSummary();
    const { proxy: revokedEpoch, revoke } = Proxy.revocable(
      { ...prev.epoch },
      {}
    );
    revoke();

    const throwingPoolEpoch: Record<string, unknown> = { ...prev.epoch };
    Object.defineProperty(throwingPoolEpoch, 'poolRate', {
      enumerable: true,
      get() {
        throw new Error('poolRate getter threw');
      },
    });

    for (const badEpoch of [
      null,
      [],
      new Date(),
      Object.create(prev.epoch),
      revokedEpoch,
      throwingPoolEpoch,
      { ...prev.epoch, epochNumber: Number.NaN },
      { ...prev.epoch, epochNumber: -1 },
      { ...prev.epoch, poolRate: Number.POSITIVE_INFINITY },
      { ...prev.epoch, poolRate: -100 },
      { ...prev.epoch, status: 'invalid' },
      { ...prev.epoch, startsAt: 12345 },
      { ...prev.epoch, endsAt: {} },
      { ...prev.epoch, fixedCap: 'yes' },
    ]) {
      const merged = mergeRewardsHubSummaryUpdate(prev, {
        ...prev,
        epoch: badEpoch,
      });
      assert.equal(merged.epoch, prev.epoch);
    }
  });

  it('sanitizes quests, ledger, rankPerks, and spendUtilities into dense validated arrays', () => {
    const prev = buildAuthenticatedSummary();
    const { proxy: revokedItem, revoke } = Proxy.revocable(
      { ...prev.quests[0]! },
      {}
    );
    revoke();

    // Sparse quests array containing valid, duplicate, malformed, and revoked items
    const sparseQuests: unknown[] = [];
    sparseQuests[2] = {
      id: 'q-valid',
      code: 'weekly_verified_review',
      frequency: 'weekly',
      title: 'Write 1 verified review\u0000\uD800',
      progress: 1,
      target: 1,
      xpReward: 120,
      rateReward: -0,
      status: 'completed',
    };
    sparseQuests[4] = {
      id: 'q-valid', // duplicate id dropped
      code: 'weekly_verified_review',
      frequency: 'weekly',
      title: 'Duplicate',
      progress: 0,
      target: 1,
      xpReward: 10,
      rateReward: 0,
      status: 'active',
    };
    sparseQuests[5] = {
      id: 'q-bad-freq',
      code: 'x',
      frequency: 'hourly',
      title: 'Bad',
      progress: 0,
      target: 1,
      xpReward: 10,
      rateReward: 0,
      status: 'active',
    };
    sparseQuests[6] = revokedItem;

    // Sparse ledger array with valid negative delta, invalid balanceAfter, and bad type
    const sparseLedger: unknown[] = [];
    sparseLedger[3] = {
      id: 'led-new',
      createdAt: '2026-12-12T05:00:00.000Z',
      description: 'Spend credit',
      entryType: 'spend',
      deltaRate: -15.5,
      balanceAfter: null,
    };
    sparseLedger[4] = {
      id: 'led-bad-balance',
      createdAt: '2026-12-12T05:00:00.000Z',
      description: 'Corrupt',
      entryType: 'spend',
      deltaRate: 5,
      balanceAfter: Number.NaN,
    };
    sparseLedger[5] = {
      id: 'led-bad-type',
      createdAt: '2026-12-12T05:00:00.000Z',
      description: 'Unknown type',
      entryType: 'exploit',
      deltaRate: 5,
      balanceAfter: 10,
    };

    const merged = mergeRewardsHubSummaryUpdate(prev, {
      ...prev,
      quests: sparseQuests,
      ledger: sparseLedger,
      rankPerks: [
        {
          tier: 'gold',
          minLevel: 12,
          minXp: 3000,
          dailyEnergy: 20,
          standardWeight: 1.5,
          verifiedWeight: 3.0,
        },
        {
          tier: 'gold', // duplicate dropped
          minLevel: 99,
          minXp: 9999,
          dailyEnergy: 99,
          standardWeight: 9,
          verifiedWeight: 9,
        },
        {
          tier: 'invalid_tier',
          minLevel: 1,
          minXp: 0,
          dailyEnergy: 10,
          standardWeight: 1,
          verifiedWeight: 2,
        },
      ],
      spendUtilities: [
        { id: 'super_upvote', costRate: 5 },
        { id: 'super_upvote', costRate: 999 }, // duplicate dropped
        { id: 'unknown_utility', costRate: 10 },
        { id: 'dos_ai_credit', costRate: Number.NaN },
      ],
    });

    assert.equal(merged.quests.length, 1);
    assert.equal(Object.hasOwn(merged.quests, 0), true);
    assert.equal(merged.quests[0]?.id, 'q-valid');
    assert.equal(merged.quests[0]?.title, 'Write 1 verified review');
    assert.equal(Object.is(merged.quests[0]?.rateReward, 0), true);

    assert.equal(merged.ledger.length, 1);
    assert.equal(Object.hasOwn(merged.ledger, 0), true);
    assert.equal(merged.ledger[0]?.id, 'led-new');
    assert.equal(merged.ledger[0]?.deltaRate, -15.5);
    assert.equal(merged.ledger[0]?.balanceAfter, null);

    assert.equal(merged.rankPerks.length, 1);
    assert.equal(merged.rankPerks[0]?.tier, 'gold');

    assert.equal(merged.spendUtilities.length, 1);
    assert.equal(merged.spendUtilities[0]?.id, 'super_upvote');
    assert.equal(merged.spendUtilities[0]?.costRate, 5);
  });

  it('preserves prev slices when incoming arrays are holes-only, all-invalid, empty reference tables, or non-arrays', () => {
    const prev = buildAuthenticatedSummary();
    const holesOnly = new Array(5);

    const merged = mergeRewardsHubSummaryUpdate(prev, {
      ...prev,
      quests: holesOnly,
      ledger: [{ id: 'bad', entryType: 'nope', deltaRate: Number.NaN }],
      rankPerks: [],
      spendUtilities: [],
    });

    assert.equal(merged.quests, prev.quests);
    assert.equal(merged.ledger, prev.ledger);
    assert.equal(merged.rankPerks, prev.rankPerks);
    assert.equal(merged.spendUtilities, prev.spendUtilities);

    // Legitimately empty ledger on healthy response is accepted
    const emptyLedgerMerged = mergeRewardsHubSummaryUpdate(prev, {
      ...prev,
      ledger: [],
    });
    assert.deepEqual(emptyLedgerMerged.ledger, []);
  });

  it('preserves degraded-merge semantics and rejects non-boolean truthy authenticated on degraded updates', () => {
    const anon = buildAnonymousSummary();
    const authed = buildAuthenticatedSummary();

    // Non-boolean truthy authenticated must not pass degraded auth check
    const forgedDegraded = mergeRewardsHubSummaryUpdate(anon, {
      ...authed,
      degraded: true,
      authenticated: 'true',
    });
    assert.equal(forgedDegraded, anon);

    // Authenticated degraded update with valid epoch/quests and malformed ledger preserves prev ledger
    const partialDegraded = mergeRewardsHubSummaryUpdate(authed, {
      ...authed,
      degraded: true,
      epochDegraded: false,
      questsDegraded: false,
      epoch: { ...authed.epoch, epochNumber: 52, poolRate: 80000 },
      ledger: [{ id: 'corrupt', deltaRate: Number.NaN }],
    });
    assert.equal(partialDegraded.authenticated, true);
    assert.equal(partialDegraded.epoch.epochNumber, 52);
    assert.equal(partialDegraded.ledger, authed.ledger);
  });

  it('renders prototype-key quest codes safely without crashing next-intl lookup', () => {
    const summary: RewardsHubSummary = {
      ...buildAnonymousSummary(),
      quests: [
        {
          id: 'q-proto',
          code: 'toString',
          frequency: 'daily',
          title: 'Custom safe quest title',
          progress: 1,
          target: 2,
          xpReward: 10,
          rateReward: 0,
          status: 'active',
        },
      ],
    };
    const messages = pickClientMessages(
      enMessages as unknown as Record<string, unknown>,
      'rewards'
    );
    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'en', messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(RewardsHubClient, {
          initialSummary: summary,
          locale: 'en',
        })
      )
    );
    assert.ok(html.includes('Custom safe quest title'));
  });
});

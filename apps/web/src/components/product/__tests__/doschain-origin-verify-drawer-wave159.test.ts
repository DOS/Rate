import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import enMessages from '../../../../locales/en.json';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import {
  buildDosChainAttestationUrl,
  buildDosChainTxUrl,
  buildDosChainVerifyLabels,
  buildOriginEvidencePath,
  type OriginProofVerificationResult,
  type ProductAttestationSummary,
} from '@/lib/product-origin-verify-client';
import DosChainOriginVerifyDrawer, {
  DOSCHAIN_VERIFY_OVERALL_TIMEOUT_MS,
  MAX_EXPECTED_GTIN_KEY_ENTRIES,
  MAX_EXPECTED_GTIN_TOKEN_LENGTH,
  buildDosChainAttestationPropKey,
  isDrawerRunCurrent,
  sanitizeDosChainEvidenceUrl,
  sanitizeDosChainHttpsUrl,
  verifyDosChainOriginWithRefresh,
} from '../DosChainOriginVerifyDrawer';
import LazyDosChainOriginVerifyDrawer from '../LazyDosChainOriginVerifyDrawer';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DRAWER_PATH = join(TEST_DIR, '../DosChainOriginVerifyDrawer.tsx');

const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c' as const;
const SAMPLE_SCHEMA_UID =
  '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001' as const;
const SAMPLE_BUNDLE_HASH =
  '0x2ba68d369f4f38a6d28e0472cc31a14af6d73b38a9fbd32de42fd96bb95ba9b8' as const;
const SAMPLE_TX_HASH =
  '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f' as const;
const MASTER_PRODUCT_ID = '22222222-2222-4222-8222-222222225520';
const VALID_GTIN = '8934563138165';

const BASE_SUMMARY: ProductAttestationSummary = {
  attestationUid: SAMPLE_UID,
  chainId: 7979,
  schemaUid: SAMPLE_SCHEMA_UID,
  evidenceBundleHash: SAMPLE_BUNDLE_HASH,
  txHash: SAMPLE_TX_HASH,
  verifierTier: 1,
  activeCertCount: 2,
  status: 'active',
  revokedAt: null,
  revocationReason: null,
  supersededByUid: null,
  expiresAt: '2028-12-19T00:00:00Z',
};

function makeVerifiedOutcome(
  overrides?: Partial<OriginProofVerificationResult>
): OriginProofVerificationResult {
  return {
    status: 'verified',
    ok: true,
    reason: null,
    network: 'mainnet',
    chainId: 7979,
    attestationUid: SAMPLE_UID,
    computedSha256: SAMPLE_BUNDLE_HASH,
    onChainCertBundleHash: SAMPLE_BUNDLE_HASH,
    onChainStatus: 'valid',
    attester: '0x7979f1310d4e608f7E0f75C44228de40DAeAa77E',
    schemaUid: SAMPLE_SCHEMA_UID,
    gtin14: `0${VALID_GTIN}`,
    originCountry: 'VN',
    verifierTier: 1,
    activeCertCount: 2,
    verifiedAt: 1766102400,
    timeCreated: '2026-12-19T00:00:00Z',
    expirationTime: '2028-12-19T00:00:00Z',
    revocationTime: null,
    attestationUrl: buildDosChainAttestationUrl(SAMPLE_UID, 'mainnet'),
    txUrl: buildDosChainTxUrl(SAMPLE_TX_HASH, 'mainnet'),
    evidenceUrl: buildOriginEvidencePath(SAMPLE_UID, 'mainnet'),
    evidenceCertificationsCount: 2,
    ...overrides,
  };
}

function makeTranslator(dict: Record<string, string>) {
  return (key: string): string => {
    const val = dict[key];
    assert.ok(typeof val === 'string', `Missing key: ${key}`);
    return val;
  };
}

describe('DosChainOriginVerifyDrawer Wave 159 timeouts, aborts, and cleanup (DOS/Rate#5520)', () => {
  it('short-circuits immediately on pre-aborted or throwing AbortSignal without allocating timers or calling steps', async () => {
    const origSetTimeout = globalThis.setTimeout;
    let timersCreated = 0;
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      timersCreated += 1;
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout;

    try {
      const controller = new AbortController();
      controller.abort();

      let refreshCalled = 0;
      let verifyCalled = 0;
      let summaryRefreshedCalled = 0;

      const outcome = await verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: VALID_GTIN,
        signal: controller.signal,
        onSummaryRefreshed: () => {
          summaryRefreshedCalled += 1;
        },
        refreshSummaryImpl: async () => {
          refreshCalled += 1;
          return {
            summary: BASE_SUMMARY,
            refreshed: false,
            uidChanged: false,
            refreshThrottled: false,
          };
        },
        verifyOriginProofImpl: async () => {
          verifyCalled += 1;
          return makeVerifiedOutcome();
        },
      });

      assert.equal(outcome, null);
      assert.equal(timersCreated, 0);
      assert.equal(refreshCalled, 0);
      assert.equal(verifyCalled, 0);
      assert.equal(summaryRefreshedCalled, 0);

      // Signal whose aborted getter throws must also fail safe as aborted.
      const throwingSignal = {
        get aborted() {
          throw new Error('signal getter threw');
        },
        addEventListener() {},
        removeEventListener() {},
      } as unknown as AbortSignal;

      const throwingOutcome = await verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        signal: throwingSignal,
        refreshSummaryImpl: async () => {
          refreshCalled += 1;
          return {
            summary: BASE_SUMMARY,
            refreshed: false,
            uidChanged: false,
            refreshThrottled: false,
          };
        },
      });

      assert.equal(throwingOutcome, null);
      assert.equal(timersCreated, 0);
      assert.equal(refreshCalled, 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it('bounds overall verification with injectable timeoutMs (default 15_000 ms), aborts linked controller, and returns TIMEOUT', async () => {
    assert.equal(DOSCHAIN_VERIFY_OVERALL_TIMEOUT_MS, 15_000);

    // 1. Timeout during stalled refresh step
    let refreshLinkedSignal: AbortSignal | undefined;
    let verifyCalledAfterRefreshTimeout = 0;
    const refreshTimeoutOutcome = await verifyDosChainOriginWithRefresh({
      currentSummary: BASE_SUMMARY,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: VALID_GTIN,
      timeoutMs: 20,
      refreshSummaryImpl: async (input) => {
        refreshLinkedSignal = input.signal;
        return new Promise(() => {
          // Intentionally hung promise that ignores signal.
        });
      },
      verifyOriginProofImpl: async () => {
        verifyCalledAfterRefreshTimeout += 1;
        return makeVerifiedOutcome();
      },
    });

    assert.ok(refreshLinkedSignal);
    assert.equal(refreshLinkedSignal?.aborted, true);
    assert.equal(verifyCalledAfterRefreshTimeout, 0);
    assert.ok(refreshTimeoutOutcome);
    assert.equal(refreshTimeoutOutcome.status, 'unavailable');
    assert.equal(refreshTimeoutOutcome.ok, false);
    assert.equal(refreshTimeoutOutcome.reason, 'TIMEOUT');

    // 2. Timeout during stalled verify step
    let verifyLinkedSignal: AbortSignal | undefined;
    const verifyTimeoutOutcome = await verifyDosChainOriginWithRefresh({
      currentSummary: BASE_SUMMARY,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: VALID_GTIN,
      timeoutMs: 20,
      refreshSummaryImpl: async () => ({
        summary: BASE_SUMMARY,
        refreshed: false,
        uidChanged: false,
        refreshThrottled: false,
      }),
      verifyOriginProofImpl: async (input) => {
        verifyLinkedSignal = input.signal;
        return new Promise(() => {
          // Intentionally hung promise.
        });
      },
    });

    assert.ok(verifyLinkedSignal);
    assert.equal(verifyLinkedSignal?.aborted, true);
    assert.ok(verifyTimeoutOutcome);
    assert.equal(verifyTimeoutOutcome.status, 'unavailable');
    assert.equal(verifyTimeoutOutcome.ok, false);
    assert.equal(verifyTimeoutOutcome.reason, 'TIMEOUT');

    // 3. Invalid timeoutMs values fall back to default 15_000 ms (do not expire immediately)
    for (const badTimeout of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const okOutcome = await verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        timeoutMs: badTimeout,
        refreshSummaryImpl: async () => ({
          summary: BASE_SUMMARY,
          refreshed: false,
          uidChanged: false,
          refreshThrottled: false,
        }),
        verifyOriginProofImpl: async () => makeVerifiedOutcome(),
      });
      assert.equal(okOutcome?.status, 'verified');
    }
  });

  it('consistently returns null when caller signal aborts mid-flight or when a step rejects while aborted', async () => {
    // 1. Mid-refresh caller abort on hung promise
    const ctrl1 = new AbortController();
    let linked1: AbortSignal | undefined;
    let refreshed1 = 0;
    const p1 = verifyDosChainOriginWithRefresh({
      currentSummary: BASE_SUMMARY,
      signal: ctrl1.signal,
      timeoutMs: 5_000,
      onSummaryRefreshed: () => {
        refreshed1 += 1;
      },
      refreshSummaryImpl: async (input) => {
        linked1 = input.signal;
        return new Promise(() => {});
      },
    });
    ctrl1.abort();
    assert.equal(await p1, null);
    assert.equal(linked1?.aborted, true);
    assert.equal(refreshed1, 0);

    // 2. Refresh step rejects synchronously/asynchronously when caller signal aborts
    const ctrl2 = new AbortController();
    const p2 = verifyDosChainOriginWithRefresh({
      currentSummary: BASE_SUMMARY,
      signal: ctrl2.signal,
      timeoutMs: 5_000,
      refreshSummaryImpl: (input) =>
        new Promise((_resolve, reject) => {
          input.signal?.addEventListener(
            'abort',
            () =>
              reject(new DOMException('Aborted during refresh', 'AbortError')),
            { once: true }
          );
        }),
    });
    ctrl2.abort();
    assert.equal(await p2, null);

    // 3. Verify step rejects while caller signal is aborted
    const ctrl3 = new AbortController();
    const p3 = verifyDosChainOriginWithRefresh({
      currentSummary: BASE_SUMMARY,
      signal: ctrl3.signal,
      timeoutMs: 5_000,
      refreshSummaryImpl: async () => ({
        summary: BASE_SUMMARY,
        refreshed: false,
        uidChanged: false,
        refreshThrottled: false,
      }),
      verifyOriginProofImpl: (input) =>
        new Promise((_resolve, reject) => {
          input.signal?.addEventListener(
            'abort',
            () => reject(new Error('Verify step aborted')),
            { once: true }
          );
        }),
    });
    await new Promise((r) => setTimeout(r, 5));
    ctrl3.abort();
    assert.equal(await p3, null);

    // 4. Non-aborted unexpected rejection still propagates so runVerification fails closed
    await assert.rejects(
      () =>
        verifyDosChainOriginWithRefresh({
          currentSummary: BASE_SUMMARY,
          timeoutMs: 5_000,
          refreshSummaryImpl: async () => {
            throw new Error('unexpected refresh crash');
          },
        }),
      /unexpected refresh crash/
    );
  });

  it('always clears the overall timeout timer across success, 429, malformed shapes, timeout, abort, and throw', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const created = new Set<ReturnType<typeof setTimeout>>();
    const cleared = new Set<ReturnType<typeof setTimeout>>();

    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const id = origSetTimeout(fn, ms, ...args);
      created.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      cleared.add(id);
      origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      // Success
      await verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        refreshSummaryImpl: async () => ({
          summary: BASE_SUMMARY,
          refreshed: false,
          uidChanged: false,
          refreshThrottled: false,
        }),
        verifyOriginProofImpl: async () => makeVerifiedOutcome(),
      });

      // 429 throttled
      await verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        refreshSummaryImpl: async () => ({
          summary: BASE_SUMMARY,
          refreshed: false,
          uidChanged: false,
          refreshThrottled: true,
        }),
      });

      // Malformed refreshed
      await verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        refreshSummaryImpl: (async () => null) as unknown as NonNullable<
          Parameters<
            typeof verifyDosChainOriginWithRefresh
          >[0]['refreshSummaryImpl']
        >,
      });

      // Timeout
      await verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        timeoutMs: 15,
        refreshSummaryImpl: () => new Promise(() => {}),
      });

      // Caller abort
      const ctrl = new AbortController();
      const pending = verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        signal: ctrl.signal,
        refreshSummaryImpl: () => new Promise(() => {}),
      });
      ctrl.abort();
      await pending;

      // Unexpected throw
      await assert.rejects(() =>
        verifyDosChainOriginWithRefresh({
          currentSummary: BASE_SUMMARY,
          refreshSummaryImpl: async () => {
            throw new Error('boom');
          },
        })
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }

    assert.equal(created.size, 6);
    for (const id of created) {
      assert.equal(
        cleared.has(id),
        true,
        'every created overall verification timeout must be cleared'
      );
    }
  });
});

describe('DosChainOriginVerifyDrawer Wave 159 shape validation and callback isolation (DOS/Rate#5520)', () => {
  it('validates refreshed shapes fail-closed and never calls onSummaryRefreshed on malformed refreshed payloads', async () => {
    const pollutedRefreshed = JSON.parse(
      '{"__proto__":{"polluted":true},"summary":null,"refreshed":false,"uidChanged":false,"refreshThrottled":false}'
    ) as unknown;
    const pollutedSummary = JSON.parse(
      `{"__proto__":{"polluted":true},"attestationUid":"${SAMPLE_UID}","chainId":7979,"schemaUid":"${SAMPLE_SCHEMA_UID}","evidenceBundleHash":"${SAMPLE_BUNDLE_HASH}","txHash":"${SAMPLE_TX_HASH}","verifierTier":1,"activeCertCount":2,"status":"active"}`
    ) as unknown;
    const delegatedRefreshed = Object.create({
      summary: BASE_SUMMARY,
      refreshed: false,
      uidChanged: false,
      refreshThrottled: false,
    });

    const malformedRefreshedList: unknown[] = [
      null,
      undefined,
      'ok',
      42,
      [],
      {},
      pollutedRefreshed,
      delegatedRefreshed,
      {
        summary: BASE_SUMMARY,
        refreshed: 'true',
        uidChanged: false,
        refreshThrottled: false,
      },
      {
        summary: BASE_SUMMARY,
        refreshed: false,
        uidChanged: false,
        refreshThrottled: 'false',
      },
      {
        summary: null,
        refreshed: false,
        uidChanged: false,
        refreshThrottled: false,
      },
      {
        summary: null,
        refreshed: true,
        uidChanged: false,
        refreshThrottled: false,
      },
      {
        summary: { ...BASE_SUMMARY, attestationUid: 'not-hex' },
        refreshed: true,
        uidChanged: false,
        refreshThrottled: false,
      },
      {
        summary: pollutedSummary,
        refreshed: true,
        uidChanged: false,
        refreshThrottled: false,
      },
    ];

    for (const badRefreshed of malformedRefreshedList) {
      let callbackCalls = 0;
      let verifyCalls = 0;
      const outcome = await verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        onSummaryRefreshed: () => {
          callbackCalls += 1;
        },
        refreshSummaryImpl: (async () =>
          badRefreshed) as unknown as NonNullable<
          Parameters<
            typeof verifyDosChainOriginWithRefresh
          >[0]['refreshSummaryImpl']
        >,
        verifyOriginProofImpl: async () => {
          verifyCalls += 1;
          return makeVerifiedOutcome();
        },
      });

      assert.ok(outcome);
      assert.equal(outcome.status, 'unavailable');
      assert.equal(outcome.ok, false);
      assert.equal(outcome.reason, 'NETWORK_ERROR');
      assert.equal(callbackCalls, 0);
      assert.equal(verifyCalls, 0);
    }
  });

  it('validates verifyOriginProofClient outcome shapes fail-closed', async () => {
    const valid = makeVerifiedOutcome();
    const pollutedOutcome = JSON.parse(
      JSON.stringify(valid).replace('{', '{"__proto__":{"polluted":true},')
    ) as unknown;
    const delegatedOutcome = Object.create(valid);

    const malformedOutcomes: unknown[] = [
      null,
      undefined,
      'verified',
      [],
      {},
      pollutedOutcome,
      delegatedOutcome,
      { ...valid, status: 'bogus_status' },
      { ...valid, status: 'verified', ok: false },
      { ...valid, status: 'revoked', ok: true, reason: 'ONCHAIN_REVOKED' },
      { ...valid, status: 'verified', ok: true, reason: 'NETWORK_ERROR' },
      { ...valid, status: 'unavailable', ok: false, reason: '' },
      { ...valid, network: 'mainnet', chainId: 3939 },
      { ...valid, network: 'testnet', chainId: 7979 },
      { ...valid, attestationUid: '0x1234' },
      { ...valid, attestationUrl: 123 },
      { ...valid, txUrl: null },
      { ...valid, evidenceUrl: undefined },
    ];

    for (const badOutcome of malformedOutcomes) {
      const result = await verifyDosChainOriginWithRefresh({
        currentSummary: BASE_SUMMARY,
        refreshSummaryImpl: async () => ({
          summary: BASE_SUMMARY,
          refreshed: false,
          uidChanged: false,
          refreshThrottled: false,
        }),
        verifyOriginProofImpl: (async () =>
          badOutcome) as unknown as NonNullable<
          Parameters<
            typeof verifyDosChainOriginWithRefresh
          >[0]['verifyOriginProofImpl']
        >,
      });

      assert.ok(result);
      assert.equal(result.status, 'unavailable');
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'NETWORK_ERROR');
    }
  });

  it('isolates synchronous onSummaryRefreshed callback errors and still completes verification', async () => {
    const revokedSummary: ProductAttestationSummary = {
      ...BASE_SUMMARY,
      status: 'regulatory_revoked',
      revokedAt: '2026-12-20T00:00:00Z',
      revocationReason: 'regulatory_revoked',
    };

    let receivedSummaryStatus: string | null = null;
    const outcome = await verifyDosChainOriginWithRefresh({
      currentSummary: BASE_SUMMARY,
      nowMs: Date.parse('2026-12-21T00:00:00Z'),
      onSummaryRefreshed: () => {
        throw new Error('React state setter exploded');
      },
      refreshSummaryImpl: async () => ({
        summary: revokedSummary,
        refreshed: true,
        uidChanged: false,
        refreshThrottled: false,
      }),
      verifyOriginProofImpl: async (input) => {
        receivedSummaryStatus = input.summary.status;
        return makeVerifiedOutcome({
          status: 'revoked',
          ok: false,
          reason: 'DB_REGULATORY_REVOKED',
        });
      },
    });

    assert.equal(receivedSummaryStatus, 'regulatory_revoked');
    assert.ok(outcome);
    assert.equal(outcome.status, 'revoked');
    assert.equal(outcome.reason, 'DB_REGULATORY_REVOKED');

    // If onSummaryRefreshed aborts the caller signal, verification short-circuits to null.
    const ctrl = new AbortController();
    let verifyCalledAfterCallbackAbort = 0;
    const abortedByCallback = await verifyDosChainOriginWithRefresh({
      currentSummary: BASE_SUMMARY,
      signal: ctrl.signal,
      nowMs: Date.parse('2026-12-21T00:00:00Z'),
      onSummaryRefreshed: () => {
        ctrl.abort();
      },
      refreshSummaryImpl: async () => ({
        summary: revokedSummary,
        refreshed: true,
        uidChanged: false,
        refreshThrottled: false,
      }),
      verifyOriginProofImpl: async () => {
        verifyCalledAfterCallbackAbort += 1;
        return makeVerifiedOutcome();
      },
    });
    assert.equal(abortedByCallback, null);
    assert.equal(verifyCalledAfterCallbackAbort, 0);
  });
});

describe('DosChainOriginVerifyDrawer Wave 159 stale-run guards, bounded prop key, and URL sanitization (DOS/Rate#5520)', () => {
  it('guards stale, superseded, aborted, and unmounted drawer runs via isDrawerRunCurrent', () => {
    assert.equal(
      isDrawerRunCurrent({
        signalAborted: false,
        isMounted: true,
        currentRunSeq: 3,
        expectedRunSeq: 3,
      }),
      true
    );
    assert.equal(
      isDrawerRunCurrent({
        signalAborted: true,
        isMounted: true,
        currentRunSeq: 3,
        expectedRunSeq: 3,
      }),
      false
    );
    assert.equal(
      isDrawerRunCurrent({
        signalAborted: false,
        isMounted: false,
        currentRunSeq: 3,
        expectedRunSeq: 3,
      }),
      false
    );
    assert.equal(
      isDrawerRunCurrent({
        signalAborted: false,
        isMounted: true,
        currentRunSeq: 4,
        expectedRunSeq: 3,
      }),
      false
    );
  });

  it('bounds expectedGtins entries and token lengths and reads attestation fields safely in buildDosChainAttestationPropKey', () => {
    assert.equal(MAX_EXPECTED_GTIN_KEY_ENTRIES, 64);
    assert.equal(MAX_EXPECTED_GTIN_TOKEN_LENGTH, 64);

    // 1. Bounds to max 64 unique entries even when 120 unique GTINs are supplied
    const manyGtins = Array.from({ length: 120 }, (_, i) =>
      String(8934563100000 + i)
    );
    const boundedKey = buildDosChainAttestationPropKey({
      attestation: BASE_SUMMARY,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtins: manyGtins,
    });
    const parsedBounded = JSON.parse(boundedKey) as unknown[];
    const parsedGtins = parsedBounded[14] as string[];
    assert.equal(parsedGtins.length, MAX_EXPECTED_GTIN_KEY_ENTRIES);

    // 2. Bounds token length to max 64 chars without splitting UTF-16 surrogate pairs
    const emoji = '\uD83D\uDE80';
    const longNumeric = '9'.repeat(150);
    const longEmojiBoundary = `${'a'.repeat(63)}${emoji}tail`;
    const keyLongTokens = buildDosChainAttestationPropKey({
      attestation: BASE_SUMMARY,
      expectedGtin: longNumeric,
      expectedGtins: [longNumeric, longEmojiBoundary, '893\u0000\uD800123'],
    });
    const parsedLong = JSON.parse(keyLongTokens) as unknown[];
    assert.equal(parsedLong[13], '9'.repeat(64));
    const parsedLongGtins = parsedLong[14] as string[];
    for (const token of parsedLongGtins) {
      assert.ok(token.length <= MAX_EXPECTED_GTIN_TOKEN_LENGTH);
      assert.equal(HAS_LONE_SURROGATE_RE.test(token), false);
    }
    assert.ok(parsedLongGtins.includes('a'.repeat(63)));
    assert.ok(parsedLongGtins.includes('893123'));

    // 3. Handles huge sparse arrays, throwing element getters, revoked Proxies, and own __proto__ safely
    const sparse = new Array<string>(1_000_000);
    sparse[0] = '8934563138165';
    sparse[5] = '0195949035937';
    const sparseKey = buildDosChainAttestationPropKey({
      attestation: BASE_SUMMARY,
      expectedGtins: sparse,
    });
    assert.deepEqual((JSON.parse(sparseKey) as unknown[])[14], [
      '0195949035937',
      '8934563138165',
    ]);

    const throwingArray: unknown[] = ['8934563138165'];
    Object.defineProperty(throwingArray, '1', {
      enumerable: true,
      get() {
        throw new Error('boom getter');
      },
    });
    const throwingArrayKey = buildDosChainAttestationPropKey({
      attestation: BASE_SUMMARY,
      expectedGtins: throwingArray as readonly string[],
    });
    assert.deepEqual((JSON.parse(throwingArrayKey) as unknown[])[14], [
      '8934563138165',
    ]);

    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const delegatedAtt = Object.create(
      BASE_SUMMARY
    ) as ProductAttestationSummary;
    const pollutedAtt = JSON.parse(
      `{"__proto__":{"polluted":true},"attestationUid":"${SAMPLE_UID}"}`
    ) as ProductAttestationSummary;

    for (const badParams of [
      null,
      undefined,
      revocable.proxy,
      { attestation: revocable.proxy, expectedGtins: revocable.proxy },
      { attestation: delegatedAtt, expectedGtins: null },
      { attestation: pollutedAtt, expectedGtins: null },
    ]) {
      const safeKey = buildDosChainAttestationPropKey(
        badParams as Parameters<typeof buildDosChainAttestationPropKey>[0]
      );
      assert.equal(typeof safeKey, 'string');
      const tuple = JSON.parse(safeKey) as unknown[];
      assert.equal(tuple[0], '');
      assert.equal(tuple[1], 0);
      assert.deepEqual(tuple[14], []);
    }
  });

  it('sanitizes attestationUrl, txUrl (https: only), and evidenceUrl (/api/v1/rate/origin-evidence/ or https:) with static fallbacks', () => {
    const fallbackAttUrl = buildDosChainAttestationUrl(SAMPLE_UID, 'mainnet');
    const fallbackTxUrl = buildDosChainTxUrl(SAMPLE_TX_HASH, 'mainnet');
    const fallbackEvUrl = buildOriginEvidencePath(SAMPLE_UID, 'mainnet');

    // Valid https: URLs pass
    assert.equal(
      sanitizeDosChainHttpsUrl(
        `https://doschain.com/attestation/${SAMPLE_UID}`,
        fallbackAttUrl
      ),
      `https://doschain.com/attestation/${SAMPLE_UID}`
    );
    assert.equal(
      sanitizeDosChainHttpsUrl(
        `https://doscan.io/tx/${SAMPLE_TX_HASH}`,
        fallbackTxUrl
      ),
      `https://doscan.io/tx/${SAMPLE_TX_HASH}`
    );

    // Unsafe schemes, http:, credentials, private hosts, control chars, surrogates, and empties fall back
    const unsafeHttpsInputs: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      42,
      `http://doschain.com/attestation/${SAMPLE_UID}`,
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.example/attestation',
      '/api/v1/rate/origin-evidence/0x1234.json',
      'https://user:pass@doschain.com/attestation/0x1',
      'https://localhost/attestation/0x1',
      'https://127.0.0.1/attestation/0x1',
      'https://169.254.169.254/latest/meta-data',
      'https://doschain.com/attestation/\uD800',
      'https://doschain.com/attestation/\nbad',
      `https://doschain.com/${'a'.repeat(600)}`,
    ];
    for (const unsafe of unsafeHttpsInputs) {
      assert.equal(
        sanitizeDosChainHttpsUrl(unsafe, fallbackAttUrl),
        fallbackAttUrl,
        `sanitizeDosChainHttpsUrl must reject: ${String(unsafe)}`
      );
      assert.equal(
        sanitizeDosChainHttpsUrl(unsafe, fallbackTxUrl),
        fallbackTxUrl,
        `sanitizeDosChainHttpsUrl(tx) must reject: ${String(unsafe)}`
      );
    }

    // Valid relative /api/v1/rate/origin-evidence/ and https: evidenceUrl pass
    assert.equal(
      sanitizeDosChainEvidenceUrl(
        fallbackEvUrl,
        '/api/v1/rate/origin-evidence/fallback.json'
      ),
      fallbackEvUrl
    );
    assert.equal(
      sanitizeDosChainEvidenceUrl(
        `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json?chain=mainnet`,
        fallbackEvUrl
      ),
      `https://rate.vn/api/v1/rate/origin-evidence/${SAMPLE_UID}.json?chain=mainnet`
    );

    // Unsafe / traversal / wrong-prefix evidenceUrl inputs fall back to staticEvidenceUrl
    const unsafeEvidenceInputs: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      '/api/v1/rate/origin-evidence/',
      '/api/v1/rate/origin-evidence/../../admin',
      '/api/v1/rate/origin-evidence/%2e%2e/secret',
      '/api/v1/rate/origin-evidence/foo\\bar',
      '/api/v1/rate/origin-evidence/foo%5cbar',
      '/api/v1/rate/origin-evidence/foo bar.json',
      '/api/v1/rate/origin-evidence/foo\nbar.json',
      '/api/v1/rate/origin-evidence/foo\uD800.json',
      `/api/v1/rate/origin-evidence/${'a'.repeat(550)}.json`,
      '/api/v1/rate/other-endpoint',
      '//evil.example/api/v1/rate/origin-evidence/x.json',
      'http://rate.vn/api/v1/rate/origin-evidence/x.json',
      'javascript:alert(1)',
      'data:application/json,{}',
      'https://localhost/api/v1/rate/origin-evidence/x.json',
      'https://user:pass@rate.vn/api/v1/rate/origin-evidence/x.json',
    ];
    for (const unsafe of unsafeEvidenceInputs) {
      assert.equal(
        sanitizeDosChainEvidenceUrl(unsafe, fallbackEvUrl),
        fallbackEvUrl,
        `sanitizeDosChainEvidenceUrl must reject: ${String(unsafe)}`
      );
    }
  });

  it('preserves lifecycle guards, required fail-closed catch block, hygiene rules, and byte-identical SSR markup', () => {
    const src = readFileSync(DRAWER_PATH, 'utf8');

    assert.ok(src.includes('isMountedRef'));
    assert.ok(src.includes('runSeqRef'));
    assert.ok(src.includes('isDrawerRunCurrent('));
    assert.ok(src.includes('sanitizeDosChainHttpsUrl('));
    assert.ok(src.includes('sanitizeDosChainEvidenceUrl('));
    assert.ok(
      /queueMicrotask\(\(\) => \{\s*if \(!isMountedRef\.current\) return;/.test(
        src
      ),
      'handleOpenChange focus microtask must guard against unmount'
    );
    assert.ok(
      /} catch \{\s*if \(controller\.signal\.aborted\) return;\s*setResult\(buildUnavailableOriginProofResult\(activeSummary\)\);/.test(
        src
      ),
      'must preserve exact fail-closed catch block asserted by product-origin-regulatory-section.test.ts'
    );

    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
    assert.equal(src.includes('bg-white'), false);
    assert.equal(src.includes('object-cover'), false);
    assert.equal(src.includes('react-icons'), false);
    assert.equal(
      /import\s+(?!type\b)[^;]*['"]@\/lib\/product-origin-profile['"]/.test(
        src
      ),
      false
    );
    assert.equal(/\bconsole\.(?:log|debug|info|warn|error)\b/.test(src), false);

    // Verify SSR markup remains byte-identical to LazyDosChainOriginVerifyDrawer
    const enLabels = buildDosChainVerifyLabels(
      makeTranslator(enMessages.productOrigin as Record<string, string>),
      'dosChain'
    );
    const lazyHtml = renderToStaticMarkup(
      React.createElement(LazyDosChainOriginVerifyDrawer, {
        attestation: BASE_SUMMARY,
        labels: enLabels,
        locale: 'en',
      })
    );
    const heavyHtml = renderToStaticMarkup(
      React.createElement(DosChainOriginVerifyDrawer, {
        attestation: BASE_SUMMARY,
        labels: enLabels,
      })
    ).replace(/<dialog\b[\s\S]*<\/dialog>/, '');

    assert.equal(lazyHtml, heavyHtml);
  });
});

import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NextRequest } from 'next/server';
import type {
  PublicBusinessDetail,
  PublicBusinessProfile,
} from '@/lib/business-directory';
import {
  DOS_CHAIN_MAINNET_CONFIG,
  DOS_CHAIN_VERIFY_ORIGIN,
  MAX_EVIDENCE_BYTES,
  MAX_ORIGIN_VERIFY_JSON_BYTES,
  RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION,
  refreshAttestationSummaryFromOriginLookup,
  verifyOriginProofClient,
  type ProductAttestationSummary,
} from '@/lib/product-origin-verify-client';
import { buildOriginAttestationPayload } from '@/lib/product-origin-attestation';
import {
  sendAssistantChatMessage,
  type AssistantChatMessage,
  type AssistantNoticeKind,
} from '@/components/assistant/AssistantSidebar';
import type { AssistantPageContext } from '@/components/assistant/assistant-context';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import { handleMcpHttpPost, type McpDataReaders } from '@/server/rate/mcp';

Object.assign(globalThis, { AsyncLocalStorage });

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testDir, '../..');

type CancelMode =
  'never_settle' | 'async_reject' | 'non_promise' | 'sync_throw';

const CANCEL_MODES: readonly CancelMode[] = [
  'never_settle',
  'async_reject',
  'non_promise',
  'sync_throw',
];

const MASTER_PRODUCT_ID = '22222222-2222-4222-8222-222222222221';
const GTIN13 = '8934563138165';
const GTIN14 = '08934563138165';
const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c' as const;
const SAMPLE_TX_HASH =
  '0x4c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b7b2f' as const;
const SAMPLE_SCHEMA_UID =
  '0x111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0001' as const;
const NOW_MS = Date.parse('2026-12-26T03:00:00Z');
const FUTURE_EXPIRES_AT = '2027-12-26T00:00:00Z';
const FIXED_ISO = '2026-12-26T03:00:00.000Z';

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      results.push(...collectSourceFiles(fullPath));
      continue;
    }
    if (!entry.isFile()) continue;
    if (!/\.(?:ts|tsx)$/.test(entry.name)) continue;
    if (/\.test\.(?:ts|tsx)$/.test(entry.name)) continue;
    results.push(fullPath);
  }
  return results;
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms: ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function makeCancelResult(mode: CancelMode): unknown {
  if (mode === 'never_settle') {
    return new Promise<void>(() => {});
  }
  if (mode === 'async_reject') {
    return Promise.reject(new Error('simulated async cancel rejection'));
  }
  if (mode === 'non_promise') {
    return 42;
  }
  throw new TypeError('simulated sync cancel failure');
}

function makeOriginFixture() {
  const cfg = DOS_CHAIN_MAINNET_CONFIG;
  const built = buildOriginAttestationPayload({
    masterProductId: MASTER_PRODUCT_ID,
    dosOrgId: '33333333-3333-4333-8333-333333333331',
    gtin14: GTIN13,
    originCountry: 'CN',
    verifierTier: 1,
    verifiedAt: Math.floor(NOW_MS / 1000) - 3600,
    expirationTime: Math.floor(Date.parse(FUTURE_EXPIRES_AT) / 1000),
    now: Math.floor(NOW_MS / 1000),
    certifications: [
      {
        certType: 'vn_cr_ict',
        certNumber: 'A0123456789',
        issuingAuthority: 'VNTA',
        issuedAt: '2026-09-10',
        expiresAt: '2029-09-10',
        officialLookupUrl: 'https://vnta.gov.vn/lookup',
        verificationStatus: 'authority_matched',
        provenance: 'regulatory_registry',
      },
    ],
  });

  const summary: ProductAttestationSummary = {
    attestationUid: SAMPLE_UID,
    chainId: 7979,
    schemaUid: SAMPLE_SCHEMA_UID,
    evidenceBundleHash: built.payload.certBundleHash,
    txHash: SAMPLE_TX_HASH,
    verifierTier: 1,
    activeCertCount: 1,
    status: 'active',
    revokedAt: null,
    revocationReason: null,
    supersededByUid: null,
    expiresAt: FUTURE_EXPIRES_AT,
  };

  const attestationPayload: Record<string, unknown> = {
    uid: SAMPLE_UID,
    status: 'valid',
    schemaUid: SAMPLE_SCHEMA_UID,
    schemaString: RATE_PRODUCT_ORIGIN_SCHEMA_DEFINITION,
    attester: cfg.contracts.DOSAttester,
    recipient: '0x0000000000000000000000000000000000000000',
    revocable: true,
    revocationTime: null,
    expirationTime: FUTURE_EXPIRES_AT,
    timeCreated: '2026-12-25T00:05:00Z',
    decodedPayload: {
      masterProductHash: built.payload.masterProductHash,
      gtin14: GTIN14,
      originCountry: 'CN',
      verifierTier: 1,
      activeCertCount: 1,
      certBundleHash: built.payload.certBundleHash,
      verifiedAt: Math.floor(NOW_MS / 1000) - 3600,
    },
    links: {
      easContract: `${cfg.explorerUrl}/address/${cfg.contracts.EAS}`,
      attester: `${cfg.explorerUrl}/address/${cfg.contracts.DOSAttester}`,
      recipient: null,
      schemaRegistry: `${cfg.explorerUrl}/address/${cfg.contracts.SchemaRegistry}`,
    },
  };

  return {
    summary,
    attestationPayload,
    canonicalJcsJson: built.canonicalJcsJson,
    sha256Hex: built.payload.certBundleHash,
  };
}

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
  });
}

async function postMcp(
  payload: unknown,
  readers?: Partial<McpDataReaders>
): Promise<{
  status: number;
  json: Record<string, unknown>;
}> {
  const req = new Request('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'x-forwarded-for': '203.0.113.122',
    },
    body: JSON.stringify(payload),
  }) as unknown as NextRequest;
  const res = await handleMcpHttpPost(req, {
    ...(readers ? { readers } : {}),
    rateLimiter: makeFreshLimiter(),
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

const SAMPLE_PUBLIC_BUSINESS: PublicBusinessProfile = {
  id: '11111111-1111-4111-8111-111111115027',
  slug: 'wave122-biz-vn',
  name: 'Wave 122 Verified Store',
  legal_name: 'Wave 122 Verified Store JSC',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor'],
  country_code: 'VN',
  website_url: 'https://wave122-biz.vn',
  primary_domain: 'wave122-biz.vn',
  additional_domains: [],
  logo_url: null,
  description: 'Verified electronics retailer.',
  verification_status: 'verified',
  domain_verified_at: FIXED_ISO,
  verified_at: FIXED_ISO,
  approved_listing_count: 0,
  created_at: FIXED_ISO,
  updated_at: FIXED_ISO,
};

const SAMPLE_PUBLIC_DETAIL: PublicBusinessDetail = {
  business: SAMPLE_PUBLIC_BUSINESS,
  listings: [],
};

const SAMPLE_ASSISTANT_CONTEXT: AssistantPageContext = {
  pageType: 'home',
  pathname: '/en',
  locale: 'en',
};

describe('Wave 122 static source guards for stream cleanup unification (DOS/Rate#5027)', () => {
  test('zero direct reader.cancel( or .body.cancel( calls remain in apps/web/src outside fetch-response.ts', () => {
    const files = collectSourceFiles(webSrcDir);
    assert.ok(files.length > 50, 'expected to scan apps/web/src source files');

    const offenders: string[] = [];
    const directCancelRe = /\breader\.cancel\s*\(|\.body\??\.cancel\s*\(/;

    for (const filePath of files) {
      const rel = path.relative(webSrcDir, filePath).replace(/\\/g, '/');
      if (rel === 'lib/fetch-response.ts') continue;
      const src = fs.readFileSync(filePath, 'utf8');
      if (directCancelRe.test(src)) {
        offenders.push(rel);
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Found direct reader.cancel( or .body.cancel( calls outside fetch-response.ts: ${offenders.join(', ')}`
    );
  });

  test('target files use @/lib/fetch-response helpers and remove duplicate cancel helpers', () => {
    const assistantSrc = fs.readFileSync(
      path.join(webSrcDir, 'components/assistant/AssistantSidebar.tsx'),
      'utf8'
    );
    const verifyClientSrc = fs.readFileSync(
      path.join(webSrcDir, 'lib/product-origin-verify-client.ts'),
      'utf8'
    );
    const mcpSrc = fs.readFileSync(
      path.join(webSrcDir, 'server/rate/mcp.ts'),
      'utf8'
    );

    assert.match(assistantSrc, /\bcancelStreamReaderBestEffort\(/);
    assert.match(assistantSrc, /\breleaseStreamReaderLockBestEffort\(/);
    assert.match(assistantSrc, /\bcancelUnreadResponseBody\(msgRes\)/);

    assert.equal(/\bcancelBodyQuietly\b/.test(verifyClientSrc), false);
    assert.match(verifyClientSrc, /\bcancelStreamReaderBestEffort\(/);
    assert.match(verifyClientSrc, /\breleaseStreamReaderLockBestEffort\(/);
    assert.match(verifyClientSrc, /\bcancelUnreadResponseBody\(/);

    assert.equal(/\bcancelMcpBodyReaderBestEffort\b/.test(mcpSrc), false);
    assert.match(mcpSrc, /\bcancelStreamReaderBestEffort\(/);
    assert.match(mcpSrc, /\breleaseStreamReaderLockBestEffort\(/);
    assert.match(mcpSrc, /\bcancelUnreadResponseBody\(request\)/);
  });
});

describe('Wave 122 product-origin-verify-client bounded reads, abort racing, and sibling cancellation', () => {
  test('rejects oversized streamed evidence (>512 KB) without unbounded buffering, handles all cancel modes, releases locks, and cancels stalled sibling', async () => {
    assert.equal(MAX_EVIDENCE_BYTES, 512 * 1024);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const fx = makeOriginFixture();
      const chunk128k = new Uint8Array(128 * 1024).fill(65);

      for (const cancelMode of CANCEL_MODES) {
        let evidenceChunksRead = 0;
        const evidenceEvents: string[] = [];
        const siblingEvents: string[] = [];

        const result = await raceWithTimeout(
          verifyOriginProofClient({
            summary: fx.summary,
            expectedMasterProductId: MASTER_PRODUCT_ID,
            expectedGtin: GTIN13,
            nowMs: NOW_MS,
            fetchImpl: (async (input) => {
              const url = String(input);
              if (url.startsWith(`${DOS_CHAIN_VERIFY_ORIGIN}/`)) {
                // Stalled sibling attestation stream that must be aborted & released when evidence overflows.
                return {
                  ok: true,
                  status: 200,
                  headers: new Headers({ 'content-type': 'application/json' }),
                  body: {
                    getReader() {
                      return {
                        read() {
                          return new Promise(() => {});
                        },
                        cancel() {
                          siblingEvents.push('cancel');
                          return makeCancelResult(cancelMode);
                        },
                        releaseLock() {
                          siblingEvents.push('releaseLock');
                        },
                      };
                    },
                  },
                } as unknown as Response;
              }
              return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                body: {
                  getReader() {
                    return {
                      async read() {
                        evidenceChunksRead += 1;
                        return { done: false, value: chunk128k };
                      },
                      cancel() {
                        evidenceEvents.push('cancel');
                        return makeCancelResult(cancelMode);
                      },
                      releaseLock() {
                        evidenceEvents.push('releaseLock');
                      },
                    };
                  },
                },
              } as unknown as Response;
            }) as typeof fetch,
          }),
          500,
          `oversized streamed evidence/${cancelMode}`
        );

        assert.equal(result.status, 'mismatch');
        assert.equal(result.ok, false);
        assert.equal(result.reason, 'INVALID_EVIDENCE_JSON');
        assert.equal(
          evidenceChunksRead,
          5,
          'must stop reading immediately once 512 KB cap is crossed'
        );
        assert.deepEqual(evidenceEvents, ['cancel', 'releaseLock']);
        assert.deepEqual(siblingEvents, ['cancel', 'releaseLock']);
      }

      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('rejects oversized Content-Length pre-check and oversized streamed attestation JSON while cancelling sibling response bodies', async () => {
    const fx = makeOriginFixture();

    // 1. Oversized Content-Length on attestationRes cancels both without calling getReader() on attestationRes
    let attGetReaderCalls = 0;
    let attBodyCancelCalls = 0;
    const siblingEvidenceEvents: string[] = [];

    const clRes = await raceWithTimeout(
      verifyOriginProofClient({
        summary: fx.summary,
        nowMs: NOW_MS,
        fetchImpl: (async (input) => {
          const url = String(input);
          if (url.startsWith(`${DOS_CHAIN_VERIFY_ORIGIN}/`)) {
            return {
              ok: true,
              status: 200,
              headers: new Headers({
                'content-length': String(MAX_ORIGIN_VERIFY_JSON_BYTES + 1),
              }),
              body: {
                getReader() {
                  attGetReaderCalls += 1;
                  return {};
                },
                cancel() {
                  attBodyCancelCalls += 1;
                  return new Promise<void>(() => {});
                },
              },
            } as unknown as Response;
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  read() {
                    return new Promise(() => {});
                  },
                  cancel() {
                    siblingEvidenceEvents.push('cancel');
                    return new Promise<void>(() => {});
                  },
                  releaseLock() {
                    siblingEvidenceEvents.push('releaseLock');
                  },
                };
              },
            },
          } as unknown as Response;
        }) as typeof fetch,
      }),
      500,
      'oversized attestation Content-Length'
    );

    assert.equal(clRes.status, 'mismatch');
    assert.equal(clRes.reason, 'INVALID_ATTESTATION_PAYLOAD');
    assert.equal(attGetReaderCalls, 0);
    assert.equal(attBodyCancelCalls, 1);
    assert.deepEqual(siblingEvidenceEvents, ['cancel', 'releaseLock']);

    // 2. Partial fetch failure cancels the fulfilled sibling response body non-blockingly
    let fulfilledSiblingCancel = 0;
    const partialFetchRes = await raceWithTimeout(
      verifyOriginProofClient({
        summary: fx.summary,
        nowMs: NOW_MS,
        fetchImpl: (async (input) => {
          const url = String(input);
          if (url.startsWith(`${DOS_CHAIN_VERIFY_ORIGIN}/`)) {
            return {
              ok: true,
              status: 200,
              headers: new Headers(),
              body: {
                cancel() {
                  fulfilledSiblingCancel += 1;
                  return new Promise<void>(() => {});
                },
              },
            } as unknown as Response;
          }
          throw new Error('simulated evidence network failure');
        }) as typeof fetch,
      }),
      500,
      'partial fetch failure sibling cancel'
    );
    assert.equal(partialFetchRes.status, 'unavailable');
    assert.equal(partialFetchRes.reason, 'NETWORK_ERROR');
    assert.equal(fulfilledSiblingCancel, 1);

    // 3. Stalled body races timeoutMs cleanly and releases locks without hanging
    const stalledAttEvents: string[] = [];
    const stalledEvEvents: string[] = [];
    const timeoutRes = await raceWithTimeout(
      verifyOriginProofClient({
        summary: fx.summary,
        timeoutMs: 40,
        nowMs: NOW_MS,
        fetchImpl: (async (input) => {
          const url = String(input);
          const targetEvents = url.startsWith(`${DOS_CHAIN_VERIFY_ORIGIN}/`)
            ? stalledAttEvents
            : stalledEvEvents;
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  read() {
                    return new Promise(() => {});
                  },
                  cancel() {
                    targetEvents.push('cancel');
                    return new Promise<void>(() => {});
                  },
                  releaseLock() {
                    targetEvents.push('releaseLock');
                  },
                };
              },
            },
          } as unknown as Response;
        }) as typeof fetch,
      }),
      500,
      'stalled body timeout race'
    );
    assert.equal(timeoutRes.status, 'unavailable');
    assert.equal(timeoutRes.reason, 'TIMEOUT');
    assert.deepEqual(stalledAttEvents, ['cancel', 'releaseLock']);
    assert.deepEqual(stalledEvEvents, ['cancel', 'releaseLock']);

    // 4. HTTP 200 HTML maintenance page on attestation endpoint returns unavailable/NETWORK_ERROR (not red mismatch)
    const htmlAttestationRes = await raceWithTimeout(
      verifyOriginProofClient({
        summary: fx.summary,
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        nowMs: NOW_MS,
        fetchImpl: (async (input) => {
          const url = String(input);
          if (url.startsWith(`${DOS_CHAIN_VERIFY_ORIGIN}/`)) {
            return new Response('<html><body>Maintenance</body></html>', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            });
          }
          return new Response(fx.canonicalJcsJson, {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-content-sha256': fx.sha256Hex,
            },
          });
        }) as typeof fetch,
      }),
      500,
      '200 HTML attestation body'
    );
    assert.equal(htmlAttestationRes.status, 'unavailable');
    assert.equal(htmlAttestationRes.ok, false);
    assert.equal(htmlAttestationRes.reason, 'NETWORK_ERROR');

    // 5. UTF-8 BOM-prefixed JSON attestation response parses cleanly (default TextDecoder strips BOM)
    const bomBytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode(JSON.stringify(fx.attestationPayload)),
    ]);
    const bomRes = await verifyOriginProofClient({
      summary: fx.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      nowMs: NOW_MS,
      fetchImpl: (async (input) => {
        const url = String(input);
        if (url.startsWith(`${DOS_CHAIN_VERIFY_ORIGIN}/`)) {
          return new Response(bomBytes, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(fx.canonicalJcsJson, {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-content-sha256': fx.sha256Hex,
          },
        });
      }) as typeof fetch,
    });
    assert.equal(bomRes.status, 'verified');
    assert.equal(bomRes.ok, true);
  });

  test('bounds !evidenceRes.ok error JSON, bounds refreshAttestationSummaryFromOriginLookup JSON, and preserves minimal body-less mock fallbacks', async () => {
    const fx = makeOriginFixture();

    // 1. Oversized error body on !evidenceRes.ok cancels non-blockingly and returns EVIDENCE_HTTP_ERROR
    let errCancelCalls = 0;
    let errReleaseCalls = 0;
    const hugeChunk = new Uint8Array(128 * 1024).fill(120);
    const errBodyRes = await raceWithTimeout(
      verifyOriginProofClient({
        summary: fx.summary,
        nowMs: NOW_MS,
        fetchImpl: (async (input) => {
          const url = String(input);
          if (url.startsWith(`${DOS_CHAIN_VERIFY_ORIGIN}/`)) {
            return new Response(JSON.stringify(fx.attestationPayload), {
              status: 200,
            });
          }
          return {
            ok: false,
            status: 500,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  async read() {
                    return { done: false, value: hugeChunk };
                  },
                  cancel() {
                    errCancelCalls += 1;
                    return new Promise<void>(() => {});
                  },
                  releaseLock() {
                    errReleaseCalls += 1;
                  },
                };
              },
            },
          } as unknown as Response;
        }) as typeof fetch,
      }),
      500,
      'oversized evidence error body'
    );
    assert.equal(errBodyRes.status, 'unavailable');
    assert.equal(errBodyRes.reason, 'EVIDENCE_HTTP_ERROR');
    assert.equal(errCancelCalls, 1);
    assert.equal(errReleaseCalls, 1);

    // 2. Minimal mock responses without .body still verify end-to-end
    const rawEvidenceBytes = new TextEncoder().encode(fx.canonicalJcsJson);
    const minimalMockRes = await verifyOriginProofClient({
      summary: fx.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      nowMs: NOW_MS,
      fetchImpl: (async (input) => {
        const url = String(input);
        if (url.startsWith(`${DOS_CHAIN_VERIFY_ORIGIN}/`)) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            async json() {
              return fx.attestationPayload;
            },
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-content-sha256': fx.sha256Hex }),
          async arrayBuffer() {
            return rawEvidenceBytes.buffer.slice(
              rawEvidenceBytes.byteOffset,
              rawEvidenceBytes.byteOffset + rawEvidenceBytes.byteLength
            );
          },
        } as unknown as Response;
      }) as typeof fetch,
    });
    assert.equal(minimalMockRes.status, 'verified');
    assert.equal(minimalMockRes.ok, true);

    // 3. refreshAttestationSummaryFromOriginLookup bounds oversized streamed JSON and stalled bodies
    let lookupCancelCalls = 0;
    let lookupReleaseCalls = 0;
    const oversizedLookup = await raceWithTimeout(
      refreshAttestationSummaryFromOriginLookup({
        currentSummary: fx.summary,
        expectedMasterProductId: MASTER_PRODUCT_ID,
        expectedGtin: GTIN13,
        nowMs: NOW_MS,
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  async read() {
                    return { done: false, value: hugeChunk };
                  },
                  cancel() {
                    lookupCancelCalls += 1;
                    return new Promise<void>(() => {});
                  },
                  releaseLock() {
                    lookupReleaseCalls += 1;
                  },
                };
              },
            },
          }) as unknown as Response) as typeof fetch,
      }),
      500,
      'oversized origin-lookup response'
    );
    assert.equal(oversizedLookup.refreshed, false);
    assert.equal(lookupCancelCalls, 1);
    assert.equal(lookupReleaseCalls, 1);

    // Minimal mock fallback on refreshAttestationSummaryFromOriginLookup
    const minimalLookup = await refreshAttestationSummaryFromOriginLookup({
      currentSummary: fx.summary,
      expectedMasterProductId: MASTER_PRODUCT_ID,
      expectedGtin: GTIN13,
      nowMs: NOW_MS,
      fetchImpl: (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          async json() {
            return {
              ok: true,
              data: {
                matched: true,
                schemaReady: true,
                match: {
                  masterProductId: MASTER_PRODUCT_ID,
                  attestation: {
                    ...fx.summary,
                    status: 'regulatory_revoked',
                    revokedAt: FIXED_ISO,
                    revocationReason: 'regulatory_revoked',
                  },
                },
              },
            };
          },
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(minimalLookup.refreshed, true);
    assert.equal(minimalLookup.summary.status, 'regulatory_revoked');
  });
});

describe('Wave 122 AssistantSidebar SSE reader cleanup and stale response cancellation', () => {
  test('cancels unread msgRes non-blockingly on stale early return before stream read', async () => {
    const abortRef: { current: AbortController | null } = { current: null };
    const sessionIdRef: { current: string | null } = {
      current: 'sess_wave122_cached',
    };
    const activeRunIdRef: { current: string | null } = { current: null };
    const callerTierRef: { current: 'guest' | 'user' | null } = {
      current: 'guest',
    };
    let cancelBodyCalls = 0;

    await raceWithTimeout(
      sendAssistantChatMessage({
        rawText: 'Compare iPhone 16 and S25',
        freshContext: SAMPLE_ASSISTANT_CONTEXT,
        abortRef,
        sessionIdRef,
        activeRunIdRef,
        callerTierRef,
        persistSessionId: (id) => {
          sessionIdRef.current = id;
        },
        setContext: () => {},
        setNotice: () => {},
        setDraft: () => {},
        setStreaming: () => {},
        setMessages: () => {},
        fetchImpl: (async () => {
          // Simulate user cancelling while fetch resolves
          abortRef.current?.abort();
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body: {
              cancel() {
                cancelBodyCalls += 1;
                return new Promise<void>(() => {});
              },
              getReader() {
                throw new Error(
                  'getReader should not be called on stale early return'
                );
              },
            },
          } as unknown as Response;
        }) as typeof fetch,
      }),
      500,
      'AssistantSidebar stale early return cancelUnreadResponseBody'
    );

    assert.equal(cancelBodyCalls, 1);
  });

  test('SSE reader handles stale exit and read errors across all cancel modes and always releases reader lock', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      for (const scenario of ['stale', 'read_error'] as const) {
        for (const cancelMode of CANCEL_MODES) {
          const abortRef: { current: AbortController | null } = {
            current: null,
          };
          const sessionIdRef: { current: string | null } = {
            current: 'sess_wave122_sse',
          };
          const activeRunIdRef: { current: string | null } = { current: null };
          const callerTierRef: { current: 'guest' | 'user' | null } = {
            current: 'guest',
          };
          const events: string[] = [];
          const notices: (AssistantNoticeKind | null)[] = [];
          let messages: AssistantChatMessage[] = [];

          await raceWithTimeout(
            sendAssistantChatMessage({
              rawText: 'Best headphones under 5M VND',
              freshContext: SAMPLE_ASSISTANT_CONTEXT,
              abortRef,
              sessionIdRef,
              activeRunIdRef,
              callerTierRef,
              persistSessionId: (id) => {
                sessionIdRef.current = id;
              },
              setContext: () => {},
              setNotice: (n) => {
                notices.push(n);
              },
              setDraft: () => {},
              setStreaming: () => {},
              setMessages: (updater) => {
                messages =
                  typeof updater === 'function' ? updater(messages) : updater;
              },
              fetchImpl: (async () =>
                ({
                  ok: true,
                  status: 200,
                  headers: new Headers({ 'content-type': 'text/event-stream' }),
                  body: {
                    getReader() {
                      return {
                        async read() {
                          if (scenario === 'stale') {
                            abortRef.current?.abort();
                            return {
                              done: false,
                              value: new TextEncoder().encode(
                                'data: {"type":"agent.message_delta","delta":"hi"}\n\n'
                              ),
                            };
                          }
                          throw new Error('simulated SSE read failure');
                        },
                        cancel() {
                          events.push('cancel');
                          return makeCancelResult(cancelMode);
                        },
                        releaseLock() {
                          events.push('releaseLock');
                        },
                      };
                    },
                  },
                }) as unknown as Response) as typeof fetch,
            }),
            500,
            `AssistantSidebar SSE ${scenario}/${cancelMode}`
          );

          assert.deepEqual(events, ['cancel', 'releaseLock']);
          if (scenario === 'read_error') {
            assert.equal(notices[notices.length - 1], 'generic');
          }
        }
      }

      // Normal EOF still releases reader lock
      const eofAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const eofSessionRef: { current: string | null } = {
        current: 'sess_wave122_eof',
      };
      const eofRunRef: { current: string | null } = { current: null };
      const eofTierRef: { current: 'guest' | 'user' | null } = {
        current: 'user',
      };
      let eofReleaseCalls = 0;
      let readCount = 0;
      let eofMessages: AssistantChatMessage[] = [];

      await sendAssistantChatMessage({
        rawText: 'Hello',
        freshContext: SAMPLE_ASSISTANT_CONTEXT,
        abortRef: eofAbortRef,
        sessionIdRef: eofSessionRef,
        activeRunIdRef: eofRunRef,
        callerTierRef: eofTierRef,
        persistSessionId: () => {},
        setContext: () => {},
        setNotice: () => {},
        setDraft: () => {},
        setStreaming: () => {},
        setMessages: (updater) => {
          eofMessages =
            typeof updater === 'function' ? updater(eofMessages) : updater;
        },
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body: {
              getReader() {
                return {
                  async read() {
                    readCount += 1;
                    if (readCount === 1) {
                      return {
                        done: false,
                        value: new TextEncoder().encode(
                          'data: {"type":"agent.message","text":"Done!"}\n\n'
                        ),
                      };
                    }
                    return { done: true, value: undefined };
                  },
                  cancel() {
                    return Promise.resolve();
                  },
                  releaseLock() {
                    eofReleaseCalls += 1;
                  },
                };
              },
            },
          }) as unknown as Response) as typeof fetch,
      });
      assert.equal(eofReleaseCalls, 1);
      assert.equal(eofMessages[eofMessages.length - 1]?.content, 'Done!');

      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Wave 122 MCP stream cleanup and rate://business/{slug} partial degradation', () => {
  test('cancels unread request body non-blockingly on early Content-Length rejection without calling getReader()', async () => {
    for (const [label, contentLength, expectedStatus] of [
      ['oversized', '9999999', 413],
      ['invalid', 'not-a-number', 400],
    ] as const) {
      let bodyCancelCalls = 0;
      let getReaderCalls = 0;
      const req = {
        url: 'https://rate.vn/api/mcp',
        method: 'POST',
        headers: new Headers({
          'content-type': 'application/json',
          accept: 'application/json',
          'content-length': contentLength,
          'x-forwarded-for': '203.0.113.123',
        }),
        body: {
          cancel() {
            bodyCancelCalls += 1;
            return new Promise<void>(() => {});
          },
          getReader() {
            getReaderCalls += 1;
            return {};
          },
        },
      } as unknown as NextRequest;

      const res = await raceWithTimeout(
        handleMcpHttpPost(req, { rateLimiter: makeFreshLimiter() }),
        500,
        `MCP early Content-Length rejection (${label})`
      );
      assert.equal(res.status, expectedStatus);
      assert.equal(bodyCancelCalls, 1);
      assert.equal(getReaderCalls, 0);
    }
  });

  test('rate://business/{slug} surfaces partial degraded:true on listings and/or organization rating without presenting empty values as authoritative facts', async () => {
    // 1. Listings degraded (detailResult.degraded === true)
    const listingsDegradedRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 101,
        method: 'resources/read',
        params: { uri: 'rate://business/wave122-biz-vn' },
      },
      {
        getPublicBusinessDetailResult: async () => ({
          status: 'ok',
          detail: SAMPLE_PUBLIC_DETAIL,
          degraded: true,
        }),
        getPublicBusinessOrganizationRatingResult: async () => ({
          rating: {
            '@type': 'AggregateRating',
            ratingValue: 4.7,
            bestRating: 5,
            worstRating: 1,
            reviewCount: 18,
          },
          degraded: false,
        }),
        nowIso: () => FIXED_ISO,
      }
    );
    assert.equal(listingsDegradedRes.json.error, undefined);
    const listingsMd = (
      listingsDegradedRes.json.result as { contents: Array<{ text: string }> }
    ).contents[0]!.text;
    assert.match(listingsMd, /Data Completeness: Partial \(degraded\)/);
    assert.match(listingsMd, /## Partial Data Notice \(Degraded\)/);
    assert.match(listingsMd, /approved listings/i);
    assert.match(
      listingsMd,
      /Approved Listings: Unavailable \(partial outage\)/
    );
    assert.equal(
      listingsMd.includes(
        'No approved listings published for this business yet.'
      ),
      false
    );
    assert.match(listingsMd, /★ 4\.7\/5/);

    // 2. Organization rating degraded (orgRatingResult.degraded === true)
    const ratingDegradedRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 102,
        method: 'resources/read',
        params: { uri: 'rate://business/wave122-biz-vn' },
      },
      {
        getPublicBusinessDetailResult: async () => ({
          status: 'ok',
          detail: SAMPLE_PUBLIC_DETAIL,
          degraded: false,
        }),
        getPublicBusinessOrganizationRatingResult: async () => ({
          rating: null,
          degraded: true,
        }),
        nowIso: () => FIXED_ISO,
      }
    );
    assert.equal(ratingDegradedRes.json.error, undefined);
    const ratingMd = (
      ratingDegradedRes.json.result as { contents: Array<{ text: string }> }
    ).contents[0]!.text;
    assert.match(ratingMd, /Data Completeness: Partial \(degraded\)/);
    assert.match(ratingMd, /aggregate buyer rating/i);
    assert.equal(
      ratingMd.includes('Aggregate Buyer Rating: N/A (0 verified reviews)'),
      false
    );
    assert.match(ratingMd, /do not treat as zero reviews/i);

    // 3. Throwing org rating reader is caught as degraded: true and surfaced clearly
    const throwingRatingRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 103,
        method: 'resources/read',
        params: { uri: 'rate://business/wave122-biz-vn' },
      },
      {
        getPublicBusinessDetailResult: async () => ({
          status: 'ok',
          detail: SAMPLE_PUBLIC_DETAIL,
          degraded: true,
        }),
        getPublicBusinessOrganizationRatingResult: async () => {
          throw new Error('simulated org rating timeout');
        },
        nowIso: () => FIXED_ISO,
      }
    );
    assert.equal(throwingRatingRes.json.error, undefined);
    const bothDegradedMd = (
      throwingRatingRes.json.result as { contents: Array<{ text: string }> }
    ).contents[0]!.text;
    assert.match(
      bothDegradedMd,
      /approved listings and aggregate buyer rating/i
    );
    assert.equal(
      bothDegradedMd.includes(
        'No approved listings published for this business yet.'
      ),
      false
    );
    assert.equal(
      bothDegradedMd.includes(
        'Aggregate Buyer Rating: N/A (0 verified reviews)'
      ),
      false
    );

    // 4. Degraded detail with non-empty listings (item enrichment degraded) labels degraded listing details accurately
    const enrichedDegradedRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 105,
        method: 'resources/read',
        params: { uri: 'rate://business/wave122-biz-vn' },
      },
      {
        getPublicBusinessDetailResult: async () => ({
          status: 'ok',
          detail: {
            business: {
              ...SAMPLE_PUBLIC_BUSINESS,
              approved_listing_count: 1,
            },
            listings: [
              {
                id: '22222222-2222-4222-8222-222222225027',
                business_id: SAMPLE_PUBLIC_BUSINESS.id,
                item_id: '33333333-3333-4333-8333-333333335027',
                master_product_id: null,
                merchant_id: null,
                listing_kind: 'product',
                relationship_role: 'authorized_seller',
                title: 'Wave 122 Flagship Phone',
                category_slug: 'smartphones',
                summary: 'Official retail unit',
                website_url: 'https://wave122-biz.vn/phone',
                address: null,
                province: null,
                price_vnd: 25_000_000,
                status: 'approved',
                reviewed_at: FIXED_ISO,
                created_at: FIXED_ISO,
                updated_at: FIXED_ISO,
                item_name: 'Wave 122 Flagship Phone',
                item_slug: 'wave-122-flagship-phone',
                item_thumbnail: null,
                item_category_slug: 'smartphones',
                item_entity_type: 'product',
                public_href: '/smartphones/wave-122-flagship-phone',
                average_rating: null,
                user_rating_weighted: null,
                total_reviews: 0,
                authentic_review_count: 0,
                min_price: null,
              },
            ],
          },
          degraded: true,
        }),
        getPublicBusinessOrganizationRatingResult: async () => ({
          rating: null,
          degraded: false,
        }),
        nowIso: () => FIXED_ISO,
      }
    );
    assert.equal(enrichedDegradedRes.json.error, undefined);
    const enrichedDegradedMd = (
      enrichedDegradedRes.json.result as { contents: Array<{ text: string }> }
    ).contents[0]!.text;
    assert.match(enrichedDegradedMd, /Data Completeness: Partial \(degraded\)/);
    assert.match(
      enrichedDegradedMd,
      /approved listing details \(ratings, prices\)/
    );
    assert.match(enrichedDegradedMd, /Approved Listings: 1/);
    assert.match(enrichedDegradedMd, /Wave 122 Flagship Phone/);

    // 5. Partial org rating with non-null computed value + degraded: true qualifies the rating line
    const partialNumericRatingRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 106,
        method: 'resources/read',
        params: { uri: 'rate://business/wave122-biz-vn' },
      },
      {
        getPublicBusinessDetailResult: async () => ({
          status: 'ok',
          detail: SAMPLE_PUBLIC_DETAIL,
          degraded: false,
        }),
        getPublicBusinessOrganizationRatingResult: async () => ({
          rating: {
            '@type': 'AggregateRating',
            ratingValue: 4.5,
            bestRating: 5,
            worstRating: 1,
            reviewCount: 12,
          },
          degraded: true,
        }),
        nowIso: () => FIXED_ISO,
      }
    );
    assert.equal(partialNumericRatingRes.json.error, undefined);
    const partialNumericMd = (
      partialNumericRatingRes.json.result as {
        contents: Array<{ text: string }>;
      }
    ).contents[0]!.text;
    assert.match(partialNumericMd, /Data Completeness: Partial \(degraded\)/);
    assert.match(
      partialNumericMd,
      /Aggregate Buyer Rating: ★ 4\.5\/5 .* \(partial data, may be incomplete\)/
    );

    // 6. Healthy response emits NO partial degradation notice
    const healthyRes = await postMcp(
      {
        jsonrpc: '2.0',
        id: 104,
        method: 'resources/read',
        params: { uri: 'rate://business/wave122-biz-vn' },
      },
      {
        getPublicBusinessDetailResult: async () => ({
          status: 'ok',
          detail: SAMPLE_PUBLIC_DETAIL,
          degraded: false,
        }),
        getPublicBusinessOrganizationRatingResult: async () => ({
          rating: null,
          degraded: false,
        }),
        nowIso: () => FIXED_ISO,
      }
    );
    assert.equal(healthyRes.json.error, undefined);
    const healthyMd = (
      healthyRes.json.result as { contents: Array<{ text: string }> }
    ).contents[0]!.text;
    assert.equal(healthyMd.includes('Partial Data Notice'), false);
    assert.equal(healthyMd.includes('Data Completeness: Partial'), false);
    assert.match(
      healthyMd,
      /No approved listings published for this business yet\./
    );
  });
});

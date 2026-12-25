/**
 * Deterministic HTTP body cleanup, byte-cap, timeout, and plain-object JSON
 * validation tests for DOS Chain relayer transport (DOS/Rate#4955).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hex32, HexAddress } from '@repo/shared-data/origin';
import {
  MAX_RELAYER_RESPONSE_BYTES,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  createDefaultChainTransport,
  type EasAttestTxRequest,
  type EasRevokeTxRequest,
} from '../attest-product-origins.js';

const KEY_HEX: Hex32 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SCHEMA_UID: Hex32 = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ATTEST_UID: Hex32 = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const TX_HASH: Hex32 = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
const CONTRACT_ADDR: HexAddress = '0x1111111111111111111111111111111111111111';

const SAMPLE_ATTEST_REQUEST: EasAttestTxRequest = {
  chainId: 3939,
  contractAddress: CONTRACT_ADDR,
  schemaUid: SCHEMA_UID,
  recipient: ZERO_ADDRESS,
  expirationTime: 1_831_536_000,
  revocable: true,
  refUid: ZERO_BYTES32,
  encodedData: '0x1234',
  calldata: '0x1234',
  idempotencyKey: KEY_HEX,
  payload: {
    masterProductHash: KEY_HEX,
    gtin14: '08934588012112',
    originCountry: 'VN',
    originCountryBytes2: '0x564e',
    certBundleHash: KEY_HEX,
    issuerOrgHash: KEY_HEX,
    verifierTier: 1,
    activeCertCount: 1,
    verifiedAt: 1_800_000_000,
  },
};

const SAMPLE_REVOKE_REQUEST: EasRevokeTxRequest = {
  chainId: 3939,
  contractAddress: CONTRACT_ADDR,
  schemaUid: SCHEMA_UID,
  attestationUid: ATTEST_UID,
  calldata: '0x5678',
  idempotencyKey: KEY_HEX,
};

function withRelayerEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevUrl = process.env.DOS_CHAIN_RELAYER_URL;
  const prevToken = process.env.DOS_CHAIN_RELAYER_TOKEN;
  process.env.DOS_CHAIN_RELAYER_URL = 'https://relayer.dos.me/api/v1/eas';
  process.env.DOS_CHAIN_RELAYER_TOKEN = 'test-relayer-token-1234567890';
  return fn().finally(() => {
    if (prevUrl === undefined) delete process.env.DOS_CHAIN_RELAYER_URL;
    else process.env.DOS_CHAIN_RELAYER_URL = prevUrl;
    if (prevToken === undefined) delete process.env.DOS_CHAIN_RELAYER_TOKEN;
    else process.env.DOS_CHAIN_RELAYER_TOKEN = prevToken;
  });
}

function makeCancelTrackedResponse(
  bodyText: string,
  status: number,
  extraHeaders?: Record<string, string>
): { response: Response; isCancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(bodyText));
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'content-type': 'application/json', ...extraHeaders },
    }),
    isCancelled: () => cancelled,
  };
}

function makeStalledResponse(status = 200): {
  response: Response;
  isCancelled: () => boolean;
} {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"partial":'));
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'content-type': 'application/json' },
    }),
    isCancelled: () => cancelled,
  };
}

function makeChunkedOversizeResponse(totalBytes: number): {
  response: Response;
  isCancelled: () => boolean;
} {
  let cancelled = false;
  let emitted = 0;
  const chunkSize = 1024;
  const chunk = new Uint8Array(chunkSize).fill(0x78); // 'x'
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (emitted >= totalBytes) {
        controller.close();
        return;
      }
      emitted += chunkSize;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, { status: 200 }),
    isCancelled: () => cancelled,
  };
}

describe('attest-product-origins relayer HTTP body cleanup & bounds (DOS/Rate#4955)', () => {
  it('cancels unread response bodies on !response.ok for attest, revoke, and lookup', async () => {
    await withRelayerEnv(async () => {
      const attestErr = makeCancelTrackedResponse('{"error":"upstream 502"}', 502);
      const revokeErr = makeCancelTrackedResponse('{"error":"rate limit"}', 429);
      const lookupErr = makeCancelTrackedResponse('{"error":"server fault"}', 500);
      let call = 0;
      const responses = [attestErr.response, revokeErr.response, lookupErr.response];

      const transport = await createDefaultChainTransport({
        chain: 'testnet',
        apply: true,
        fetchImpl: (async () => responses[call++]!) as unknown as typeof fetch,
      });

      await assert.rejects(transport.attest(SAMPLE_ATTEST_REQUEST), /HTTP 502 on attest/);
      assert.equal(attestErr.isCancelled(), true, 'attest 502 body must be cancelled');

      await assert.rejects(transport.revoke(SAMPLE_REVOKE_REQUEST), /HTTP 429 on revoke/);
      assert.equal(revokeErr.isCancelled(), true, 'revoke 429 body must be cancelled');

      await assert.rejects(
        transport.lookupAttestationByIdempotencyKey!({
          chainId: 3939,
          idempotencyKey: KEY_HEX,
        }),
        /HTTP 500 on lookup/
      );
      assert.equal(lookupErr.isCancelled(), true, 'lookup 500 body must be cancelled');
    });
  });

  it('caps JSON body bytes (header and chunked) and cancels oversized streams', async () => {
    await withRelayerEnv(async () => {
      assert.ok(MAX_RELAYER_RESPONSE_BYTES >= 64 * 1024);

      const declaredOversize = makeCancelTrackedResponse('{"attestationUid":"0x1"}', 200, {
        'content-length': '2048',
      });
      const chunkedOversize = makeChunkedOversizeResponse(4096);
      const lookupOversize = makeChunkedOversizeResponse(4096);
      let idx = 0;
      const responses = [
        declaredOversize.response,
        chunkedOversize.response,
        lookupOversize.response,
      ];

      const transport = await createDefaultChainTransport({
        chain: 'testnet',
        apply: true,
        maxResponseBytes: 512,
        fetchImpl: (async () => responses[idx++]!) as unknown as typeof fetch,
      });

      await assert.rejects(transport.attest(SAMPLE_ATTEST_REQUEST), /exceeds maximum allowed size/);
      assert.equal(declaredOversize.isCancelled(), true);

      await assert.rejects(transport.revoke(SAMPLE_REVOKE_REQUEST), /exceeds maximum allowed size/);
      assert.equal(chunkedOversize.isCancelled(), true);

      await assert.rejects(
        transport.lookupAttestationByIdempotencyKey!({
          chainId: 3939,
          idempotencyKey: KEY_HEX,
        }),
        /exceeds maximum allowed size/
      );
      assert.equal(lookupOversize.isCancelled(), true);
    });
  });

  it('aborts stalled relayer JSON body under timeout and cancels the stream', async () => {
    await withRelayerEnv(async () => {
      const stalledAttest = makeStalledResponse(200);
      const stalledLookup = makeStalledResponse(200);
      let idx = 0;
      const responses = [stalledAttest.response, stalledLookup.response];

      const transport = await createDefaultChainTransport({
        chain: 'testnet',
        apply: true,
        timeoutMs: 30,
        fetchImpl: (async () => responses[idx++]!) as unknown as typeof fetch,
      });

      await assert.rejects(
        transport.attest(SAMPLE_ATTEST_REQUEST),
        (err: unknown) => err instanceof Error && err.name === 'AbortError'
      );
      assert.equal(stalledAttest.isCancelled(), true);

      await assert.rejects(
        transport.lookupAttestationByIdempotencyKey!({
          chainId: 3939,
          idempotencyKey: KEY_HEX,
        }),
        (err: unknown) => err instanceof Error && err.name === 'AbortError'
      );
      assert.equal(stalledLookup.isCancelled(), true);
    });
  });

  it('rejects non-plain-object JSON responses on attest, revoke, and lookup, and accepts valid objects', async () => {
    await withRelayerEnv(async () => {
      for (const badBody of ['null', '[]', '"ok"', '42', 'true']) {
        const transport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          fetchImpl: (async () =>
            new Response(badBody, { status: 200 })) as unknown as typeof fetch,
        });

        await assert.rejects(
          transport.attest(SAMPLE_ATTEST_REQUEST),
          /non-object JSON response on attest/
        );

        await assert.rejects(
          transport.revoke(SAMPLE_REVOKE_REQUEST),
          /non-object JSON response on revoke/
        );

        await assert.rejects(
          transport.lookupAttestationByIdempotencyKey!({
            chainId: 3939,
            idempotencyKey: KEY_HEX,
          }),
          /missing matching idempotencyKey/
        );
      }

      const okAttest = makeCancelTrackedResponse(
        JSON.stringify({ attestationUid: ATTEST_UID, txHash: TX_HASH }),
        200
      );
      const okLookup = makeCancelTrackedResponse(
        JSON.stringify({
          idempotencyKey: KEY_HEX,
          status: 'confirmed',
          attestationUid: ATTEST_UID,
          txHash: TX_HASH,
        }),
        200
      );
      let idx = 0;
      const okResponses = [okAttest.response, okLookup.response];

      const okTransport = await createDefaultChainTransport({
        chain: 'testnet',
        apply: true,
        fetchImpl: (async () => okResponses[idx++]!) as unknown as typeof fetch,
      });

      const receipt = await okTransport.attest(SAMPLE_ATTEST_REQUEST);
      assert.equal(receipt.attestationUid, ATTEST_UID);
      assert.equal(okAttest.isCancelled(), false);

      const found = await okTransport.lookupAttestationByIdempotencyKey!({
        chainId: 3939,
        idempotencyKey: KEY_HEX,
      });
      assert.deepEqual(found, { attestationUid: ATTEST_UID, txHash: TX_HASH });
      assert.equal(okLookup.isCancelled(), false);
    });
  });
});

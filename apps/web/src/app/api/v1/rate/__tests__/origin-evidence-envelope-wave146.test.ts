import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import {
  buildOriginAttestationPayload,
  computeSha256Hex,
} from '@/lib/product-origin-attestation';
import type { RateSchemaClient } from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';

Object.assign(globalThis, { AsyncLocalStorage });

type NextServerModule = typeof import('next/server');
type RateApiModule = typeof import('@/lib/rate-api');
type OriginEvidenceRouteModule =
  typeof import('../origin-evidence/[uid]/route');

let NextRequestCtor!: NextServerModule['NextRequest'];
let rateApi!: RateApiModule;
let originEvidenceRoute!: OriginEvidenceRouteModule;

before(async () => {
  ({ NextRequest: NextRequestCtor } = await import('next/server'));
  rateApi = await import('@/lib/rate-api');
  originEvidenceRoute = await import('../origin-evidence/[uid]/route');
});

afterEach(() => {
  rateApi.setRateClientForTests(null);
  rateApi.resetRateClientForTests();
});

const SAMPLE_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a25348';
const OTHER_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a25349';

const SAMPLE_ATTESTATION = buildOriginAttestationPayload({
  masterProductId: '11111111-1111-4111-8111-111111115348',
  gtin14: '8934563138165',
  originCountry: 'VN',
  dosOrgId: '22222222-2222-4222-8222-222222225348',
  enterpriseTaxId: '0312345678',
  now: 1_800_000_000,
  verifiedAt: 1_800_000_000,
  expirationTime: 1_802_592_000,
  certifications: [
    {
      certType: 'vn_cbmp',
      certNumber: 'CBMP-5348/26/CBMP-QLD',
      issuingAuthority: 'Drug Administration of Vietnam (DAV)',
      holderName: 'Cong ty TNHH Rate Wave 146',
      issuedAt: '2026-01-15',
      expiresAt: '2030-01-15',
      officialLookupUrl: 'https://dav.gov.vn/tra-cuu-my-pham',
      verificationStatus: 'authority_matched',
      provenance: 'regulatory_registry',
    },
  ],
});

const VALID_ATTESTATION_ROW = {
  attestation_uid: SAMPLE_UID,
  evidence_bundle_hash: SAMPLE_ATTESTATION.payload.certBundleHash,
  canonical_jcs_bytes: SAMPLE_ATTESTATION.canonicalJcsJson,
};

const utf8Encoder = new TextEncoder();

let ipCounter = 1;
function nextClientIp(): string {
  const n = ipCounter;
  ipCounter += 1;
  const octet3 = Math.floor(n / 250) % 255;
  const octet4 = (n % 250) + 1;
  return `10.146.${octet3}.${octet4}`;
}

function makeOriginEvidenceClient(
  resolveResult: () => Promise<unknown> | unknown
): RateSchemaClient {
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: () => builder,
    maybeSingle: () => {
      try {
        return Promise.resolve(resolveResult());
      } catch (err) {
        return Promise.reject(err);
      }
    },
  };
  return {
    from: () => builder,
  } as unknown as RateSchemaClient;
}

function makeEvidenceRequest(uidParam = `${SAMPLE_UID}.json`): Request {
  return new NextRequestCtor(
    `https://rate.vn/api/v1/rate/origin-evidence/${uidParam}`,
    {
      headers: { 'x-forwarded-for': nextClientIp() },
    }
  );
}

function assertFailClosed500Headers(res: Response, label: string): void {
  assert.equal(res.status, 500, `${label}: expected HTTP 500`);
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label}: expected Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label}: expected X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label}: expected Access-Control-Allow-Origin: *`
  );
}

function defineOwnProto<T extends object>(obj: T): T {
  Object.defineProperty(obj, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return obj;
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeThrowingGetPrototypeOfProxy(): object {
  return new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('throwing getPrototypeOf trap');
      },
    }
  );
}

function makeThrowingOwnKeysProxy(target: Record<string, unknown>): object {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('throwing ownKeys trap');
    },
  });
}

function makeThrowingRowGetter(
  prop: 'attestation_uid' | 'evidence_bundle_hash' | 'canonical_jcs_bytes'
): Record<string, unknown> {
  const row: Record<string, unknown> = { ...VALID_ATTESTATION_ROW };
  Object.defineProperty(row, prop, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`throwing getter on row.${prop}`);
    },
  });
  return row;
}

describe('Wave 146 origin-evidence CDN cache and envelope guards (DOS/Rate#5348)', () => {
  it('exports only standard Next.js route symbols (GET, OPTIONS, runtime = nodejs)', () => {
    const exportedKeys = Object.keys(originEvidenceRoute).sort();
    assert.deepEqual(exportedKeys, ['GET', 'OPTIONS', 'runtime']);
    assert.equal(originEvidenceRoute.runtime, 'nodejs');
    assert.equal(typeof originEvidenceRoute.GET, 'function');
    assert.equal(typeof originEvidenceRoute.OPTIONS, 'function');
  });

  it('fails closed with 500 no-store on HTTP 1xx, 205, and 3xx statuses across null, valid-row, and PGRST205 envelopes', async () => {
    const blockedStatuses: ReadonlyArray<number | string> = [
      100,
      101,
      102,
      103,
      199,
      '100',
      '103',
      205,
      '205',
      ' 205 ',
      300,
      301,
      302,
      303,
      304,
      307,
      308,
      399,
      '301',
      '302',
      '304',
      '307',
    ];

    const envelopes: Array<{ label: string; response: unknown }> = [];
    for (const status of blockedStatuses) {
      envelopes.push(
        {
          label: `status=${JSON.stringify(status)} with data: null`,
          response: { data: null, error: null, status },
        },
        {
          label: `status=${JSON.stringify(status)} with valid row`,
          response: { data: VALID_ATTESTATION_ROW, error: null, status },
        },
        {
          label: `status=${JSON.stringify(status)} with PGRST205 error`,
          response: {
            data: null,
            error: {
              code: 'PGRST205',
              message: 'Could not find the table rate.product_attestations',
            },
            status,
          },
        }
      );
    }

    await withQuietConsole(async () => {
      for (const tc of envelopes) {
        rateApi.setRateClientForTests(
          makeOriginEvidenceClient(() => tc.response)
        );
        const res = await originEvidenceRoute.GET(makeEvidenceRequest(), {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assertFailClosed500Headers(res, tc.label);
        const body = (await res.json()) as { ok: boolean };
        assert.equal(body.ok, false, `${tc.label}: body.ok must be false`);
      }
    });
  });

  it('fails closed with 500 no-store on data: undefined, missing own data, and delegated prototype envelopes', async () => {
    const cases: ReadonlyArray<{ label: string; response: unknown }> = [
      {
        label: '{ data: undefined, error: null, status: 200 }',
        response: { data: undefined, error: null, status: 200 },
      },
      {
        label: '{ data: undefined, error: null, status: "200" }',
        response: { data: undefined, error: null, status: '200' },
      },
      {
        label: '{ data: undefined, error: null } (omitted status)',
        response: { data: undefined, error: null },
      },
      {
        label: '{ error: null, status: 200 } (missing data key)',
        response: { error: null, status: 200 },
      },
      {
        label: '{ error: null } (missing data and status)',
        response: { error: null },
      },
      {
        label: 'delegated prototype envelope with inherited data: null',
        response: Object.create({ data: null, error: null, status: 200 }),
      },
      {
        label: 'delegated prototype envelope with inherited valid row',
        response: Object.create({
          data: VALID_ATTESTATION_ROW,
          error: null,
          status: 200,
        }),
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of cases) {
        rateApi.setRateClientForTests(
          makeOriginEvidenceClient(() => tc.response)
        );
        const res = await originEvidenceRoute.GET(makeEvidenceRequest(), {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assertFailClosed500Headers(res, tc.label);
      }
    });
  });

  it('fails closed with 500 no-store on string "0", -0, control-char, newline, lone-surrogate, NBSP, and overlong status strings', async () => {
    const invalidStatuses: ReadonlyArray<{ label: string; status: unknown }> = [
      { label: 'string "0"', status: '0' },
      { label: 'string "00"', status: '00' },
      { label: 'string "000"', status: '000' },
      { label: 'numeric -0', status: -0 },
      { label: 'string "-0"', status: '-0' },
      { label: 'string "200\\n"', status: '200\n' },
      { label: 'string "\\n200"', status: '\n200' },
      { label: 'string "200\\r"', status: '200\r' },
      { label: 'string "\\t200"', status: '\t200' },
      { label: 'string "200\\t"', status: '200\t' },
      { label: 'string with NUL "200\\u0000"', status: '200\u0000' },
      { label: 'string with BEL "\\u0007200"', status: '\u0007200' },
      {
        label: 'string with lone high surrogate "200\\uD800"',
        status: '200\uD800',
      },
      {
        label: 'string with lone low surrogate "\\uDC00200"',
        status: '\uDC00200',
      },
      { label: 'string with NBSP "\\u00A0200"', status: '\u00A0200' },
      { label: 'string with BOM "200\\uFEFF"', status: '200\uFEFF' },
      {
        label: 'overlong padded status (17 chars)',
        status: `${' '.repeat(14)}200`,
      },
      {
        label: 'overlong padded status (100 chars)',
        status: `${' '.repeat(97)}200`,
      },
      { label: 'signed string "+200"', status: '+200' },
      { label: 'signed string "-200"', status: '-200' },
      { label: 'leading-zero string "0200"', status: '0200' },
      { label: 'decimal string "200.0"', status: '200.0' },
      { label: 'empty string ""', status: '' },
      { label: 'spaces-only string "   "', status: '   ' },
      { label: 'string "099"', status: '099' },
      { label: 'string "600"', status: '600' },
    ];

    const cases: Array<{ label: string; response: unknown }> = [];
    for (const tc of invalidStatuses) {
      cases.push(
        {
          label: `${tc.label} with data: null`,
          response: { data: null, error: null, status: tc.status },
        },
        {
          label: `${tc.label} with valid row`,
          response: {
            data: VALID_ATTESTATION_ROW,
            error: null,
            status: tc.status,
          },
        }
      );
    }

    // Invalid status strings paired with PGRST205 must also fail closed.
    for (const badStatus of [
      '0',
      '404\n',
      '404\uD800',
      `${' '.repeat(20)}404`,
    ]) {
      cases.push({
        label: `PGRST205 with invalid status ${JSON.stringify(badStatus)}`,
        response: {
          data: null,
          error: {
            code: 'PGRST205',
            message: 'Could not find the table rate.product_attestations',
          },
          status: badStatus,
        },
      });
    }

    await withQuietConsole(async () => {
      for (const tc of cases) {
        rateApi.setRateClientForTests(
          makeOriginEvidenceClient(() => tc.response)
        );
        const res = await originEvidenceRoute.GET(makeEvidenceRequest(), {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assertFailClosed500Headers(res, tc.label);
      }
    });
  });

  it('fails closed with 500 no-store on envelopes and data rows with own __proto__ or throwing traps', async () => {
    const nullProtoEnvelopeWithOwnProto = defineOwnProto(
      Object.assign(Object.create(null) as Record<string, unknown>, {
        data: null,
        error: null,
        status: 200,
      })
    );
    const nullProtoRowWithOwnProto = defineOwnProto(
      Object.assign(Object.create(null) as Record<string, unknown>, {
        ...VALID_ATTESTATION_ROW,
      })
    );
    const jsonParsedEnvelopeWithProto: unknown = JSON.parse(
      '{"__proto__":{"polluted":true},"data":null,"error":null,"status":200}'
    );
    const jsonParsedRowWithProto: unknown = JSON.parse(
      JSON.stringify({
        attestation_uid: VALID_ATTESTATION_ROW.attestation_uid,
        evidence_bundle_hash: VALID_ATTESTATION_ROW.evidence_bundle_hash,
        canonical_jcs_bytes: VALID_ATTESTATION_ROW.canonical_jcs_bytes,
      }).replace('{', '{"__proto__":{"polluted":true},')
    );

    const cases: ReadonlyArray<{ label: string; response: unknown }> = [
      {
        label: 'envelope with own __proto__ and data: null',
        response: defineOwnProto({ data: null, error: null, status: 200 }),
      },
      {
        label: 'envelope with own __proto__ and valid row',
        response: defineOwnProto({
          data: VALID_ATTESTATION_ROW,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'JSON.parse envelope with own __proto__',
        response: jsonParsedEnvelopeWithProto,
      },
      {
        label: 'null-prototype envelope with own __proto__',
        response: nullProtoEnvelopeWithOwnProto,
      },
      {
        label: 'envelope proxy with throwing ownKeys trap',
        response: makeThrowingOwnKeysProxy({
          data: null,
          error: null,
          status: 200,
        }),
      },
      {
        label: 'data row with own __proto__',
        response: {
          data: defineOwnProto({ ...VALID_ATTESTATION_ROW }),
          error: null,
          status: 200,
        },
      },
      {
        label: 'JSON.parse data row with own __proto__',
        response: {
          data: jsonParsedRowWithProto,
          error: null,
          status: 200,
        },
      },
      {
        label: 'null-prototype data row with own __proto__',
        response: {
          data: nullProtoRowWithOwnProto,
          error: null,
          status: 200,
        },
      },
      {
        label: 'data row proxy with throwing ownKeys trap',
        response: {
          data: makeThrowingOwnKeysProxy({ ...VALID_ATTESTATION_ROW }),
          error: null,
          status: 200,
        },
      },
      {
        label: 'data row with throwing getter on attestation_uid',
        response: {
          data: makeThrowingRowGetter('attestation_uid'),
          error: null,
          status: 200,
        },
      },
      {
        label: 'data row with throwing getter on evidence_bundle_hash',
        response: {
          data: makeThrowingRowGetter('evidence_bundle_hash'),
          error: null,
          status: 200,
        },
      },
      {
        label: 'data row with throwing getter on canonical_jcs_bytes',
        response: {
          data: makeThrowingRowGetter('canonical_jcs_bytes'),
          error: null,
          status: 200,
        },
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of cases) {
        rateApi.setRateClientForTests(
          makeOriginEvidenceClient(() => tc.response)
        );
        const res = await originEvidenceRoute.GET(makeEvidenceRequest(), {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assertFailClosed500Headers(res, tc.label);
      }
    });
  });

  it('verifies own data.attestation_uid matches normalizedUid before serving 200 immutable', async () => {
    const mismatchRows: ReadonlyArray<{ label: string; data: unknown }> = [
      {
        label: 'missing own attestation_uid',
        data: {
          evidence_bundle_hash: VALID_ATTESTATION_ROW.evidence_bundle_hash,
          canonical_jcs_bytes: VALID_ATTESTATION_ROW.canonical_jcs_bytes,
        },
      },
      {
        label: 'attestation_uid: undefined',
        data: {
          ...VALID_ATTESTATION_ROW,
          attestation_uid: undefined,
        },
      },
      {
        label: 'attestation_uid: null',
        data: {
          ...VALID_ATTESTATION_ROW,
          attestation_uid: null,
        },
      },
      {
        label: 'attestation_uid: empty string',
        data: {
          ...VALID_ATTESTATION_ROW,
          attestation_uid: '',
        },
      },
      {
        label: 'attestation_uid: non-hex32 string',
        data: {
          ...VALID_ATTESTATION_ROW,
          attestation_uid: 'not-a-hex32',
        },
      },
      {
        label: 'attestation_uid: different valid hex32 UID',
        data: {
          ...VALID_ATTESTATION_ROW,
          attestation_uid: OTHER_UID,
        },
      },
      {
        label: 'attestation_uid: trailing newline',
        data: {
          ...VALID_ATTESTATION_ROW,
          attestation_uid: `${SAMPLE_UID}\n`,
        },
      },
      {
        label: 'attestation_uid: trailing lone surrogate',
        data: {
          ...VALID_ATTESTATION_ROW,
          attestation_uid: `${SAMPLE_UID}\uD800`,
        },
      },
      {
        label: 'attestation_uid inherited only from prototype',
        data: Object.assign(
          Object.create({ attestation_uid: SAMPLE_UID }) as Record<
            string,
            unknown
          >,
          {
            evidence_bundle_hash: VALID_ATTESTATION_ROW.evidence_bundle_hash,
            canonical_jcs_bytes: VALID_ATTESTATION_ROW.canonical_jcs_bytes,
          }
        ),
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of mismatchRows) {
        rateApi.setRateClientForTests(
          makeOriginEvidenceClient(() => ({
            data: tc.data,
            error: null,
            status: 200,
          }))
        );
        const res = await originEvidenceRoute.GET(makeEvidenceRequest(), {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assertFailClosed500Headers(res, tc.label);
        const body = (await res.json()) as { ok: boolean; code?: string };
        assert.equal(body.ok, false, tc.label);
      }
    });

    // Case-insensitive hex32 match (uppercase hex digits in DB row) succeeds with 200 immutable.
    const uppercaseRowUid = `0x${SAMPLE_UID.slice(2).toUpperCase()}`;
    rateApi.setRateClientForTests(
      makeOriginEvidenceClient(() => ({
        data: {
          ...VALID_ATTESTATION_ROW,
          attestation_uid: uppercaseRowUid,
        },
        error: null,
        status: 200,
      }))
    );
    const upperRes = await originEvidenceRoute.GET(makeEvidenceRequest(), {
      params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
    });
    assert.equal(upperRes.status, 200);
    assert.equal(
      upperRes.headers.get('cache-control'),
      'public, max-age=31536000, immutable'
    );
    assert.equal(
      upperRes.headers.get('x-content-sha256'),
      SAMPLE_ATTESTATION.payload.certBundleHash
    );

    // Clean null-prototype envelope and null-prototype row (no own __proto__) also succeed.
    const cleanNullProtoRow = Object.assign(
      Object.create(null) as Record<string, unknown>,
      VALID_ATTESTATION_ROW
    );
    const cleanNullProtoEnvelope = Object.assign(
      Object.create(null) as Record<string, unknown>,
      {
        data: cleanNullProtoRow,
        error: null,
        status: 200,
      }
    );
    rateApi.setRateClientForTests(
      makeOriginEvidenceClient(() => cleanNullProtoEnvelope)
    );
    const nullProtoRes = await originEvidenceRoute.GET(makeEvidenceRequest(), {
      params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
    });
    assert.equal(nullProtoRes.status, 200);
    assert.equal(
      nullProtoRes.headers.get('cache-control'),
      'public, max-age=31536000, immutable'
    );
  });

  it('rejects lone UTF-16 surrogates in canonical_jcs_bytes with EVIDENCE_INTEGRITY_MISMATCH (500 no-store) even when hash matches TextEncoder output', async () => {
    const surrogateCases: ReadonlyArray<{ label: string; jcs: string }> = [
      {
        label: 'lone high surrogate',
        jcs: '{"schema":"dos.rate.origin.v1","note":"bad\uD800char"}',
      },
      {
        label: 'lone low surrogate',
        jcs: '{"schema":"dos.rate.origin.v1","note":"bad\uDC00char"}',
      },
      {
        label: 'reversed surrogate pair',
        jcs: '{"schema":"dos.rate.origin.v1","note":"\uDC00\uD800"}',
      },
      {
        label: 'trailing lone high surrogate',
        jcs: '{"schema":"dos.rate.origin.v1","note":"end\uD800"}',
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of surrogateCases) {
        // Deliberately match the U+FFFD-mutated SHA-256 produced by TextEncoder
        // so only an explicit lone-surrogate guard rejects the row.
        const mutatedHash = computeSha256Hex(utf8Encoder.encode(tc.jcs));
        rateApi.setRateClientForTests(
          makeOriginEvidenceClient(() => ({
            data: {
              attestation_uid: SAMPLE_UID,
              evidence_bundle_hash: mutatedHash,
              canonical_jcs_bytes: tc.jcs,
            },
            error: null,
            status: 200,
          }))
        );
        const res = await originEvidenceRoute.GET(makeEvidenceRequest(), {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assertFailClosed500Headers(res, tc.label);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false, tc.label);
        assert.equal(
          body.code,
          'EVIDENCE_INTEGRITY_MISMATCH',
          `${tc.label}: must return EVIDENCE_INTEGRITY_MISMATCH`
        );
      }
    });

    // Valid UTF-16 surrogate pair (emoji) with matching SHA-256 still serves 200 immutable.
    const validEmojiJcs = '{"schema":"dos.rate.origin.v1","badge":"✅😀"}';
    const validEmojiHash = computeSha256Hex(utf8Encoder.encode(validEmojiJcs));
    rateApi.setRateClientForTests(
      makeOriginEvidenceClient(() => ({
        data: {
          attestation_uid: SAMPLE_UID,
          evidence_bundle_hash: validEmojiHash,
          canonical_jcs_bytes: validEmojiJcs,
        },
        error: null,
        status: 200,
      }))
    );
    const emojiRes = await originEvidenceRoute.GET(makeEvidenceRequest(), {
      params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
    });
    assert.equal(emojiRes.status, 200);
    assert.equal(
      emojiRes.headers.get('cache-control'),
      'public, max-age=31536000, immutable'
    );
    assert.equal(emojiRes.headers.get('x-content-sha256'), validEmojiHash);
    assert.equal(await emojiRes.text(), validEmojiJcs);
  });

  it('handles hostile thrown errors safely in outer catch via safeIsError (no raw instanceof throw)', async () => {
    const throwingErrorSubclass = new Error('base');
    Object.defineProperty(throwingErrorSubclass, 'message', {
      configurable: true,
      get() {
        throw new Error('message getter boom');
      },
    });
    Object.defineProperty(throwingErrorSubclass, 'stack', {
      configurable: true,
      get() {
        throw new Error('stack getter boom');
      },
    });

    const hostileThrows: ReadonlyArray<{
      label: string;
      makeError: () => unknown;
    }> = [
      {
        label: 'revoked Proxy rejection',
        makeError: () => makeRevokedProxy(),
      },
      {
        label: 'Proxy with throwing getPrototypeOf trap',
        makeError: () => makeThrowingGetPrototypeOfProxy(),
      },
      {
        label: 'Error with throwing message/stack getters',
        makeError: () => throwingErrorSubclass,
      },
      {
        label: 'null-prototype error object',
        makeError: () =>
          Object.assign(Object.create(null) as Record<string, unknown>, {
            message: 'db down',
          }),
      },
      {
        label: 'primitive string rejection',
        makeError: () => 'upstream connection reset',
      },
    ];

    await withQuietConsole(async () => {
      for (const tc of hostileThrows) {
        rateApi.setRateClientForTests(
          makeOriginEvidenceClient(() => Promise.reject(tc.makeError()))
        );
        const res = await originEvidenceRoute.GET(makeEvidenceRequest(), {
          params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
        });
        assertFailClosed500Headers(res, tc.label);
        const body = (await res.json()) as { ok: boolean };
        assert.equal(body.ok, false, tc.label);
      }
    });
  });

  it('preserves genuine 404 (s-maxage=60) and valid 200 (immutable) invariants', async () => {
    const genuine404Cases: ReadonlyArray<{ label: string; response: unknown }> =
      [
        {
          label: 'explicit data: null with numeric 200',
          response: { data: null, error: null, status: 200 },
        },
        {
          label: 'explicit data: null with padded string " 200 "',
          response: { data: null, error: null, status: ' 200 ' },
        },
        {
          label: 'explicit data: null with omitted status',
          response: { data: null, error: null },
        },
        {
          label: 'genuine 404 PGRST205',
          response: {
            data: null,
            error: {
              code: 'PGRST205',
              message:
                'Could not find the table rate.product_attestations in the schema cache',
            },
            status: 404,
          },
        },
        {
          label: 'genuine 400 42P01',
          response: {
            data: null,
            error: {
              code: '42P01',
              message: 'relation "rate.product_attestations" does not exist',
            },
            status: 400,
          },
        },
        {
          label: 'genuine omitted-status PGRST205',
          response: {
            data: null,
            error: {
              code: 'PGRST205',
              message:
                'Could not find the table rate.product_attestations in the schema cache',
            },
          },
        },
      ];

    for (const tc of genuine404Cases) {
      rateApi.setRateClientForTests(
        makeOriginEvidenceClient(() => tc.response)
      );
      const res = await originEvidenceRoute.GET(makeEvidenceRequest(), {
        params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
      });
      assert.equal(res.status, 404, `${tc.label}: expected HTTP 404`);
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=60, stale-while-revalidate=120',
        `${tc.label}: expected 60s CDN cache`
      );
    }

    for (const status of [200, '200', ' 200 ', undefined] as const) {
      const response =
        status === undefined
          ? { data: VALID_ATTESTATION_ROW, error: null }
          : { data: VALID_ATTESTATION_ROW, error: null, status };
      rateApi.setRateClientForTests(makeOriginEvidenceClient(() => response));
      const res = await originEvidenceRoute.GET(makeEvidenceRequest(), {
        params: Promise.resolve({ uid: `${SAMPLE_UID}.json` }),
      });
      assert.equal(res.status, 200, `status=${String(status)} must return 200`);
      assert.equal(
        res.headers.get('cache-control'),
        'public, max-age=31536000, immutable'
      );
      assert.equal(
        res.headers.get('x-content-sha256'),
        SAMPLE_ATTESTATION.payload.certBundleHash
      );
      assert.equal(await res.text(), SAMPLE_ATTESTATION.canonicalJcsJson);
    }
  });
});

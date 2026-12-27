import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  AdminBusinessListingRow,
  AdminBusinessRow,
} from '../../../lib/business-directory';
import {
  executeAdminBusinessListingModerationPatch,
  executeAdminBusinessModerationPatch,
  executeAdminClaimModerationPatch,
  executeAdminModerationQueueFetch,
  executeAdminModerationSingleMutation,
  executeAdminModerationUnlock,
  executeAdminPhotoModerationPatch,
  hasAcceptableAdminModerationJsonContentType,
  isModerationNotConfiguredResponse,
  mapAdminBusinessListingModerationError,
  mapAdminBusinessModerationError,
  mapAdminClaimModerationError,
  parseAdminBusinessesQueueResponse,
  parseAdminModerationMutationResponse,
  parseAdminModerationQueueResponse,
  sanitizeAdminModerationErrorCode,
  sanitizeAdminModerationErrorMessage,
  type AdminModerationNotice,
  type AdminModerationQueueDataKey,
  type AdminModerationResponseLike,
  type AdminPlaceClaim,
  type AdminPlacePhoto,
  type ModerationQueueScope,
} from '../PlaceModerationConsole';

const testDir = dirname(fileURLToPath(import.meta.url));
const consolePath = join(testDir, '..', 'PlaceModerationConsole.tsx');

const MESSAGES = {
  unauthorizedError: 'Invalid or unauthorized moderation secret (401).',
  notConfiguredError:
    'Moderation secret is not configured on the server (503).',
  genericError: 'Could not complete the request. Please try again.',
  businessDomainConflictError:
    'This website domain is already verified for another business (409 DOMAIN_ALREADY_VERIFIED).',
  listingExclusiveRoleConflictError:
    'Another verified business already holds this exclusive role on the same item (409 EXCLUSIVE_ROLE_CONFLICT).',
  claimDnsNotVerifiedError:
    'Required DNS TXT record was not found for this domain (409 DNS_TXT_NOT_VERIFIED).',
  claimAlreadyVerifiedError:
    'Another verified owner claim already exists for this place (409 ALREADY_VERIFIED).',
  claimInvalidTransitionError:
    'Cannot transition this claim from its current state (409 INVALID_STATE_TRANSITION).',
  claimStateConflictError:
    'This claim changed concurrently (409). Refresh and try again.',
} as const;

const SAMPLE_BUSINESS: AdminBusinessRow = {
  id: 'biz-1',
  slug: 'acme-coffee',
  name: 'Acme Coffee',
  legal_name: 'Acme Coffee LLC',
  primary_type: 'place_operator',
  business_roles: ['place_operator'],
  country_code: 'VN',
  website_url: 'https://acme-coffee.vn',
  primary_domain: 'acme-coffee.vn',
  contact_email: 'owner@acme-coffee.vn',
  contact_phone: null,
  tax_id: null,
  description: null,
  verification_status: 'pending',
  domain_verified_at: null,
  verified_at: null,
  verified_by: null,
  created_by: 'user-1',
  created_at: '2026-12-26T00:00:00Z',
  updated_at: '2026-12-26T00:00:00Z',
};

const SAMPLE_LISTING: AdminBusinessListingRow = {
  id: 'listing-1',
  business_id: 'biz-1',
  business_name: 'Acme Coffee',
  business_domain: 'acme-coffee.vn',
  item_id: null,
  master_product_id: null,
  merchant_id: null,
  claim_id: null,
  listing_kind: 'place',
  relationship_role: 'owner',
  title: 'Acme Coffee District 1',
  category_slug: 'am-thuc-ca-phe',
  summary: null,
  website_url: null,
  address: null,
  province: 'Ho Chi Minh',
  price_vnd: null,
  status: 'pending_review',
  moderation_note: null,
  reviewed_by: null,
  reviewed_at: null,
  created_by: 'user-1',
  created_at: '2026-12-26T00:00:00Z',
  updated_at: '2026-12-26T00:00:00Z',
};

const SAMPLE_PHOTO: AdminPlacePhoto = {
  id: 'photo-1',
  place_id: 'place-1',
  place_title: 'Acme Coffee',
  place_slug: 'acme-coffee',
  uploader_display_name: 'Minh An',
  source: 'owner',
  review_id: null,
  url: 'https://cdn.rate.vn/place-photos/place-1/1.jpg',
  thumb_url: 'https://cdn.rate.vn/place-photos/place-1/1-thumb.jpg',
  width: 1200,
  height: 800,
  status: 'pending',
  is_primary: false,
  moderation_reason: null,
  report_count: 0,
  created_at: '2026-12-26T00:00:00Z',
};

const SAMPLE_CLAIM: AdminPlaceClaim = {
  id: 'claim-1',
  item_id: 'item-1',
  place_title: 'Acme Coffee',
  place_slug: 'acme-coffee',
  merchant_id: null,
  claimant_user_id: 'user-1',
  business_email: 'owner@acme-coffee.vn',
  verification_method: 'dns_txt',
  status: 'pending',
  verified_at: null,
  revoked_at: null,
  reviewed_by: null,
  metadata: null,
  created_at: '2026-12-26T00:00:00Z',
  updated_at: '2026-12-26T00:00:00Z',
};

function makeMockResponse(options: {
  ok?: boolean;
  status?: number;
  contentType?: string | null;
  omitHeaders?: boolean;
  headers?: AdminModerationResponseLike['headers'];
  jsonValue?: unknown;
  jsonImpl?: () => Promise<unknown>;
  cancelImpl?: () => unknown;
}) {
  let jsonCalls = 0;
  let cancelCalls = 0;

  let headers: AdminModerationResponseLike['headers'];
  if (options.headers !== undefined) {
    headers = options.headers;
  } else if (options.omitHeaders) {
    headers = undefined;
  } else {
    const h = new Headers();
    const ct =
      options.contentType === undefined
        ? 'application/json'
        : options.contentType;
    if (ct !== null) {
      h.set('content-type', ct);
    }
    headers = h;
  }

  const response: AdminModerationResponseLike = {
    ok:
      options.ok ??
      ((options.status ?? 200) >= 200 && (options.status ?? 200) < 300),
    status: options.status ?? 200,
    ...(headers !== undefined ? { headers } : {}),
    body: {
      cancel: () => {
        cancelCalls += 1;
        return options.cancelImpl ? options.cancelImpl() : Promise.resolve();
      },
    },
    json: async () => {
      jsonCalls += 1;
      if (options.jsonImpl) {
        return options.jsonImpl();
      }
      return options.jsonValue;
    },
  };

  return {
    response,
    getJsonCalls: () => jsonCalls,
    getCancelCalls: () => cancelCalls,
  };
}

function makeQueueRefs() {
  return {
    mountedRef: { current: true },
    sessionGenerationRef: { current: 1 },
    fetchSeqRef: {
      current: {
        photos: 0,
        claims: 0,
        businesses: 0,
        listings: 0,
      } as Record<ModerationQueueScope, number>,
    },
    fetchAbortRef: {
      current: {
        photos: null,
        claims: null,
        businesses: null,
        listings: null,
      } as Record<ModerationQueueScope, AbortController | null>,
    },
  };
}

describe('PlaceModerationConsole Wave 137 response envelope & content-type hardening', () => {
  test('validates JSON Content-Type strictly when headers are present while allowing omitted headers', () => {
    assert.equal(hasAcceptableAdminModerationJsonContentType({}), true);
    assert.equal(
      hasAcceptableAdminModerationJsonContentType({ headers: undefined }),
      true
    );
    assert.equal(
      hasAcceptableAdminModerationJsonContentType({ headers: null }),
      true
    );

    for (const validCt of [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON; CHARSET=UTF-8',
      'application/problem+json',
      'application/vnd.rate+json; charset=utf-8',
      'application/ld+json; profile="https://example.org"',
    ]) {
      assert.equal(
        hasAcceptableAdminModerationJsonContentType({
          headers: new Headers({ 'content-type': validCt }),
        }),
        true,
        `expected JSON content-type to pass: ${validCt}`
      );
    }

    for (const invalidCt of [
      null,
      '',
      '   ',
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      'application/octet-stream',
      'application/+json',
      'text/foo+json',
      'application/json, text/html',
      'application/json\r\nX-Injected: 1',
      'application/json; bad=\uD800',
      `application/json; pad=${'a'.repeat(600)}`,
    ]) {
      const headers =
        invalidCt === null ? new Headers() : { get: () => invalidCt };
      assert.equal(
        hasAcceptableAdminModerationJsonContentType({ headers }),
        false,
        `expected non-JSON content-type to fail: ${String(invalidCt)}`
      );
    }

    assert.equal(
      hasAcceptableAdminModerationJsonContentType({
        get headers(): never {
          throw new Error('boom');
        },
      }),
      false
    );
    assert.equal(
      hasAcceptableAdminModerationJsonContentType({
        headers: {
          get() {
            throw new Error('boom');
          },
        },
      }),
      false
    );
  });

  test('rejects HTTP 204 and 205 in queue and mutation parsers and cancels unread bodies without calling json()', async () => {
    const scopes: readonly AdminModerationQueueDataKey[] = [
      'photos',
      'claims',
      'businesses',
      'listings',
    ];

    for (const status of [204, 205]) {
      for (const dataKey of scopes) {
        const getMock = makeMockResponse({
          ok: true,
          status,
          contentType: 'application/json',
          jsonValue: { ok: true, data: { [dataKey]: [] } },
        });
        const getOutcome = await parseAdminModerationQueueResponse(
          getMock.response,
          dataKey,
          MESSAGES
        );
        assert.deepEqual(getOutcome, {
          kind: 'queue_error',
          error: MESSAGES.genericError,
        });
        assert.equal(getMock.getJsonCalls(), 0);
        assert.equal(getMock.getCancelCalls(), 1);
      }

      const bizMock = makeMockResponse({
        ok: true,
        status,
        contentType: 'application/json',
        jsonValue: { ok: true, data: { businesses: [] } },
      });
      assert.deepEqual(
        await parseAdminBusinessesQueueResponse(
          bizMock.response,
          'businesses',
          MESSAGES
        ),
        { kind: 'queue_error', error: MESSAGES.genericError }
      );
      assert.equal(bizMock.getJsonCalls(), 0);
      assert.equal(bizMock.getCancelCalls(), 1);

      const patchMock = makeMockResponse({
        ok: true,
        status,
        contentType: 'application/json',
        jsonValue: { ok: true },
      });
      const patchOutcome = await parseAdminModerationMutationResponse(
        patchMock.response,
        MESSAGES
      );
      assert.deepEqual(patchOutcome, {
        ok: false,
        status,
        code: null,
        error: MESSAGES.genericError,
      });
      assert.equal(patchMock.getJsonCalls(), 0);
      assert.equal(patchMock.getCancelCalls(), 1);
    }
  });

  test('cancels unread bodies on 401 and non-JSON Content-Type without calling json()', async () => {
    const get401 = makeMockResponse({
      ok: false,
      status: 401,
      jsonValue: { ok: false },
    });
    assert.deepEqual(
      await parseAdminModerationQueueResponse(
        get401.response,
        'photos',
        MESSAGES
      ),
      { kind: 'auth_locked', error: MESSAGES.unauthorizedError }
    );
    assert.equal(get401.getJsonCalls(), 0);
    assert.equal(get401.getCancelCalls(), 1);

    const patch401 = makeMockResponse({
      ok: false,
      status: 401,
      jsonValue: { ok: false },
    });
    assert.deepEqual(
      await parseAdminModerationMutationResponse(patch401.response, MESSAGES),
      {
        ok: false,
        authLocked: true,
        status: 401,
        code: 'UNAUTHORIZED',
        error: MESSAGES.unauthorizedError,
      }
    );
    assert.equal(patch401.getJsonCalls(), 0);
    assert.equal(patch401.getCancelCalls(), 1);

    for (const tc of [
      { ok: true, status: 200, contentType: 'text/html; charset=utf-8' },
      { ok: false, status: 503, contentType: 'text/html' },
      { ok: false, status: 502, contentType: 'text/plain' },
      { ok: true, status: 200, contentType: null },
    ]) {
      const getNonJson = makeMockResponse({
        ...tc,
        jsonValue: { ok: true, data: { claims: [] } },
      });
      assert.deepEqual(
        await parseAdminModerationQueueResponse(
          getNonJson.response,
          'claims',
          MESSAGES
        ),
        { kind: 'queue_error', error: MESSAGES.genericError }
      );
      assert.equal(getNonJson.getJsonCalls(), 0);
      assert.equal(getNonJson.getCancelCalls(), 1);

      const patchNonJson = makeMockResponse({
        ...tc,
        jsonValue: { ok: true },
      });
      assert.deepEqual(
        await parseAdminModerationMutationResponse(
          patchNonJson.response,
          MESSAGES
        ),
        {
          ok: false,
          status: tc.status,
          code: null,
          error: MESSAGES.genericError,
        }
      );
      assert.equal(patchNonJson.getJsonCalls(), 0);
      assert.equal(patchNonJson.getCancelCalls(), 1);
    }
  });

  test('fails closed with queue_error (never silent items: []) on missing/non-array data[dataKey], non-plain envelopes, and non-strict ok', async () => {
    const badPayloads: readonly unknown[] = [
      null,
      'ok',
      123,
      [],
      new Date(),
      { ok: 1, data: { photos: [SAMPLE_PHOTO] } },
      { ok: 'true', data: { photos: [SAMPLE_PHOTO] } },
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: {} },
      { ok: true, data: { photos: null } },
      { ok: true, data: { photos: 'not-an-array' } },
      { ok: true, data: { photos: { 0: SAMPLE_PHOTO } } },
      { ok: true, data: { claims: [SAMPLE_CLAIM] } },
    ];

    for (const payload of badPayloads) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: payload,
      });
      const outcome = await parseAdminModerationQueueResponse(
        mock.response,
        'photos',
        MESSAGES
      );
      assert.deepEqual(outcome, {
        kind: 'queue_error',
        error: MESSAGES.genericError,
      });
    }

    // Non-2xx status fails even if mock sets ok: true and body has ok: true
    for (const status of [0, 199, 302, 400, 500, 503]) {
      const getMock = makeMockResponse({
        ok: true,
        status,
        jsonValue: { ok: true, data: { photos: [] } },
      });
      assert.equal(
        (
          await parseAdminModerationQueueResponse(
            getMock.response,
            'photos',
            MESSAGES
          )
        ).kind,
        'queue_error'
      );

      const patchMock = makeMockResponse({
        ok: true,
        status,
        jsonValue: { ok: true },
      });
      assert.equal(
        (
          await parseAdminModerationMutationResponse(
            patchMock.response,
            MESSAGES
          )
        ).ok,
        false
      );
    }

    // Non-plain envelopes, inherited props, revoked proxies, and throwing getters fail closed
    const inheritedEnvelope = Object.create({
      ok: true,
      data: { photos: [SAMPLE_PHOTO] },
    });
    const throwingOk = {};
    Object.defineProperty(throwingOk, 'ok', {
      enumerable: true,
      get() {
        throw new Error('throwing ok getter');
      },
    });
    const throwingData = { ok: true };
    Object.defineProperty(throwingData, 'data', {
      enumerable: true,
      get() {
        throw new Error('throwing data getter');
      },
    });
    const revocable = Proxy.revocable({ ok: true, data: { photos: [] } }, {});
    revocable.revoke();

    for (const badBody of [
      inheritedEnvelope,
      throwingOk,
      throwingData,
      revocable.proxy,
    ]) {
      const mock = makeMockResponse({
        ok: true,
        status: 200,
        jsonValue: badBody,
      });
      assert.equal(
        (
          await parseAdminModerationQueueResponse(
            mock.response,
            'photos',
            MESSAGES
          )
        ).kind,
        'queue_error'
      );
    }

    // Inherited code on 503 must NOT trigger auth_locked
    const inheritedCode = Object.create({
      code: 'MODERATION_NOT_CONFIGURED',
    });
    const mock503 = makeMockResponse({
      ok: false,
      status: 503,
      jsonValue: inheritedCode,
    });
    assert.deepEqual(
      await parseAdminModerationQueueResponse(
        mock503.response,
        'photos',
        MESSAGES
      ),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );
    const mockPatch503 = makeMockResponse({
      ok: false,
      status: 503,
      jsonValue: inheritedCode,
    });
    assert.deepEqual(
      await parseAdminModerationMutationResponse(
        mockPatch503.response,
        MESSAGES
      ),
      {
        ok: false,
        status: 503,
        code: null,
        error: MESSAGES.genericError,
      }
    );

    // Minimal backward-compatible mocks omitting headers/body still succeed
    const minimalQueueMock: Pick<Response, 'ok' | 'status' | 'json'> = {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: { photos: [SAMPLE_PHOTO, null, 'bad'] },
      }),
    };
    const minimalOutcome =
      await parseAdminModerationQueueResponse<AdminPlacePhoto>(
        minimalQueueMock,
        'photos',
        MESSAGES
      );
    assert.equal(minimalOutcome.kind, 'ok');
    if (minimalOutcome.kind === 'ok') {
      assert.equal(minimalOutcome.items.length, 1);
      assert.equal(minimalOutcome.items[0]?.id, SAMPLE_PHOTO.id);
    }

    const minimalMutationMock: Pick<Response, 'ok' | 'status' | 'json'> = {
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    };
    assert.deepEqual(
      await parseAdminModerationMutationResponse(minimalMutationMock, MESSAGES),
      { ok: true }
    );

    // Genuine 503 MODERATION_NOT_CONFIGURED with application/problem+json still locks
    assert.equal(
      isModerationNotConfiguredResponse(503, 'MODERATION_NOT_CONFIGURED'),
      true
    );
    const problem503 = new Response(
      JSON.stringify({
        ok: false,
        code: 'MODERATION_NOT_CONFIGURED',
        error: 'Not configured',
      }),
      { status: 503, headers: { 'Content-Type': 'application/problem+json' } }
    );
    assert.deepEqual(
      await parseAdminModerationQueueResponse(problem503, 'photos', MESSAGES),
      { kind: 'auth_locked', error: MESSAGES.notConfiguredError }
    );
  });

  test('sanitizes and bounds server error and code strings while ignoring non-string payloads', async () => {
    assert.equal(
      sanitizeAdminModerationErrorMessage(
        'DB\x00\uD800\u202E timeout\nplease\tretry\uFEFF'
      ),
      'DB timeout please retry'
    );
    assert.equal(
      sanitizeAdminModerationErrorMessage('\x00\r\n\uD800\u202E\u200F'),
      null
    );
    assert.equal(sanitizeAdminModerationErrorMessage(12345), null);
    assert.equal(sanitizeAdminModerationErrorMessage({ msg: 'bad' }), null);
    assert.equal(
      sanitizeAdminModerationErrorMessage('A'.repeat(400))?.length,
      240
    );

    assert.equal(
      sanitizeAdminModerationErrorCode('QUERY\x00_FAILED\u202E\uD800\r\n'),
      'QUERY_FAILED'
    );
    assert.equal(
      sanitizeAdminModerationErrorCode('\x00\u202E\uD800\r\n'),
      null
    );
    assert.equal(sanitizeAdminModerationErrorCode(503), null);
    assert.equal(sanitizeAdminModerationErrorCode(['ERR']), null);
    assert.equal(sanitizeAdminModerationErrorCode('C'.repeat(200))?.length, 80);

    const dirtyQueueMock = makeMockResponse({
      ok: false,
      status: 500,
      jsonValue: {
        ok: false,
        code: 999,
        error: 'Upstream\x00\uD800\u202E failure\nretry soon',
      },
    });
    assert.deepEqual(
      await parseAdminModerationQueueResponse(
        dirtyQueueMock.response,
        'photos',
        MESSAGES
      ),
      { kind: 'queue_error', error: 'Upstream failure retry soon' }
    );

    const nonStringErrorMock = makeMockResponse({
      ok: false,
      status: 500,
      jsonValue: {
        ok: false,
        code: { nested: 'BAD' },
        error: ['not', 'a', 'string'],
      },
    });
    assert.deepEqual(
      await parseAdminModerationMutationResponse(
        nonStringErrorMock.response,
        MESSAGES
      ),
      {
        ok: false,
        status: 500,
        code: null,
        error: MESSAGES.genericError,
      }
    );

    const dirtyCodeMock = makeMockResponse({
      ok: false,
      status: 503,
      jsonValue: {
        ok: false,
        code: 'QUERY\x00_FAILED\u202E',
        error: '\x00\uD800\u202E',
      },
    });
    assert.deepEqual(
      await parseAdminModerationMutationResponse(
        dirtyCodeMock.response,
        MESSAGES
      ),
      {
        ok: false,
        status: 503,
        code: 'QUERY_FAILED',
        error: MESSAGES.genericError,
      }
    );
  });

  test('aborts stalled res.json() cleanly and cancels unread body when AbortSignal fires', async () => {
    const controller = new AbortController();
    const stalledMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonImpl: () => new Promise(() => {}),
    });

    const promise = parseAdminModerationQueueResponse(
      stalledMock.response,
      'photos',
      MESSAGES,
      controller.signal
    );
    controller.abort();
    const outcome = await promise;
    assert.deepEqual(outcome, {
      kind: 'queue_error',
      error: MESSAGES.genericError,
    });
    assert.equal(stalledMock.getCancelCalls(), 1);
  });
});

describe('PlaceModerationConsole Wave 137 business, listing, photo, and claim PATCH hardening', () => {
  test('routes business and business listing PATCH requests through hardened parser with dedicated 409 mappers', async () => {
    assert.equal(
      mapAdminBusinessModerationError(
        409,
        { code: 'DOMAIN_ALREADY_VERIFIED', error: 'raw' },
        MESSAGES
      ),
      MESSAGES.businessDomainConflictError
    );
    assert.equal(
      mapAdminBusinessListingModerationError(
        409,
        { code: 'EXCLUSIVE_ROLE_CONFLICT', error: 'raw' },
        MESSAGES
      ),
      MESSAGES.listingExclusiveRoleConflictError
    );
    assert.equal(
      mapAdminClaimModerationError(
        409,
        { code: 'DNS_TXT_NOT_VERIFIED', error: 'raw' },
        MESSAGES
      ),
      MESSAGES.claimDnsNotVerifiedError
    );

    const refs = {
      mountedRef: { current: true },
      sessionGenerationRef: { current: 1 },
    };

    // Business 409 DOMAIN_ALREADY_VERIFIED
    const biz409 = makeMockResponse({
      ok: false,
      status: 409,
      jsonValue: {
        ok: false,
        code: 'DOMAIN_ALREADY_VERIFIED',
        error: 'Duplicate domain',
      },
    });
    const bizOutcome = await executeAdminBusinessModerationPatch({
      secret: 'sec-1',
      business: SAMPLE_BUSINESS,
      nextStatus: 'verified',
      verifyDomain: true,
      messages: MESSAGES,
      refs,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        assert.equal(init?.method, 'PATCH');
        assert.equal(init?.cache, 'no-store');
        assert.equal(init?.redirect, 'error');
        assert.ok(init?.signal instanceof AbortSignal);
        assert.equal(init.signal.aborted, false);
        return biz409.response as unknown as Response;
      }) as unknown as typeof fetch,
    });
    assert.deepEqual(bizOutcome, {
      ok: false,
      status: 409,
      code: 'DOMAIN_ALREADY_VERIFIED',
      error: MESSAGES.businessDomainConflictError,
    });

    // Business 204 rejected and body cancelled
    const biz204 = makeMockResponse({
      ok: true,
      status: 204,
      jsonValue: { ok: true },
    });
    const biz204Outcome = await executeAdminBusinessModerationPatch({
      secret: 'sec-1',
      business: SAMPLE_BUSINESS,
      nextStatus: 'suspended',
      verifyDomain: false,
      messages: MESSAGES,
      refs,
      fetchImpl: (async () =>
        biz204.response as unknown as Response) as unknown as typeof fetch,
    });
    assert.deepEqual(biz204Outcome, {
      ok: false,
      status: 204,
      code: null,
      error: MESSAGES.genericError,
    });
    assert.equal(biz204.getJsonCalls(), 0);
    assert.equal(biz204.getCancelCalls(), 1);

    // Listing 409 EXCLUSIVE_ROLE_CONFLICT
    const listing409 = makeMockResponse({
      ok: false,
      status: 409,
      jsonValue: {
        ok: false,
        code: 'EXCLUSIVE_ROLE_CONFLICT',
        error: 'Role taken',
      },
    });
    const listingOutcome = await executeAdminBusinessListingModerationPatch({
      secret: 'sec-1',
      listing: SAMPLE_LISTING,
      nextStatus: 'approved',
      resolvedNote: 'Approved after review',
      itemId: 'item-uuid-1',
      messages: MESSAGES,
      refs,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        assert.equal(init?.method, 'PATCH');
        assert.equal(init?.cache, 'no-store');
        assert.equal(init?.redirect, 'error');
        assert.ok(init?.signal instanceof AbortSignal);
        assert.equal(init.signal.aborted, false);
        const parsed = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        assert.equal(parsed.entity, 'listing');
        assert.equal(parsed.listing_id, SAMPLE_LISTING.id);
        assert.equal(parsed.item_id, 'item-uuid-1');
        assert.equal(parsed.moderation_note, 'Approved after review');
        return listing409.response as unknown as Response;
      }) as unknown as typeof fetch,
    });
    assert.deepEqual(listingOutcome, {
      ok: false,
      status: 409,
      code: 'EXCLUSIVE_ROLE_CONFLICT',
      error: MESSAGES.listingExclusiveRoleConflictError,
    });

    // Listing non-JSON 503 fails closed and cancels unread body
    const listingHtml503 = makeMockResponse({
      ok: false,
      status: 503,
      contentType: 'text/html',
      jsonValue: { ok: false },
    });
    const listing503Outcome = await executeAdminBusinessListingModerationPatch({
      secret: 'sec-1',
      listing: SAMPLE_LISTING,
      nextStatus: 'rejected',
      resolvedNote: '',
      itemId: '',
      messages: MESSAGES,
      refs,
      fetchImpl: (async () =>
        listingHtml503.response as unknown as Response) as unknown as typeof fetch,
    });
    assert.deepEqual(listing503Outcome, {
      ok: false,
      status: 503,
      code: null,
      error: MESSAGES.genericError,
    });
    assert.equal(listingHtml503.getJsonCalls(), 0);
    assert.equal(listingHtml503.getCancelCalls(), 1);
  });

  test('cancels unread PATCH response bodies on stale generation or unmount without aborting in-flight PATCHes', async () => {
    const refs = {
      mountedRef: { current: true },
      sessionGenerationRef: { current: 1 },
    };

    let resolvePhoto!: (res: Response) => void;
    const photoMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: { ok: true },
    });

    let photoSignal: AbortSignal | undefined;
    const photoPromise = executeAdminPhotoModerationPatch({
      secret: 'sec-1',
      photo: SAMPLE_PHOTO,
      action: 'approve',
      resolvedReason: '',
      messages: MESSAGES,
      refs,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        assert.ok(init?.signal instanceof AbortSignal);
        assert.equal(init.signal.aborted, false);
        photoSignal = init.signal;
        return await new Promise<Response>((r) => {
          resolvePhoto = r;
        });
      }) as unknown as typeof fetch,
    });

    // Simulate unmount while PATCH is in flight
    refs.mountedRef.current = false;
    assert.equal(photoSignal?.aborted, false);
    resolvePhoto(photoMock.response as unknown as Response);
    const photoOutcome = await photoPromise;
    assert.equal(photoOutcome.ok, false);
    assert.equal(photoOutcome.code, 'STALE_SESSION');
    assert.equal(photoMock.getJsonCalls(), 0);
    assert.equal(photoMock.getCancelCalls(), 1);

    // Simulate session lockWithError (generation bump) while claim PATCH is in flight
    refs.mountedRef.current = true;
    let resolveClaim!: (res: Response) => void;
    const claimMock = makeMockResponse({
      ok: false,
      status: 401,
      jsonValue: { ok: false },
    });

    let claimSignal: AbortSignal | undefined;
    const claimPromise = executeAdminClaimModerationPatch({
      secret: 'sec-old',
      claim: SAMPLE_CLAIM,
      nextStatus: 'verified',
      resolvedNote: '',
      messages: MESSAGES,
      refs,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        assert.ok(init?.signal instanceof AbortSignal);
        assert.equal(init.signal.aborted, false);
        claimSignal = init.signal;
        return await new Promise<Response>((r) => {
          resolveClaim = r;
        });
      }) as unknown as typeof fetch,
    });

    refs.sessionGenerationRef.current += 1;
    assert.equal(claimSignal?.aborted, false);
    resolveClaim(claimMock.response as unknown as Response);
    const claimOutcome = await claimPromise;
    assert.equal(claimOutcome.ok, false);
    assert.equal(claimOutcome.authLocked, undefined);
    assert.equal(claimOutcome.code, 'STALE_SESSION');
    assert.equal(claimMock.getJsonCalls(), 0);
    assert.equal(claimMock.getCancelCalls(), 1);
  });
});

describe('PlaceModerationConsole Wave 137 per-scope AbortController, unlock, and mutation race guards', () => {
  test('executeAdminModerationQueueFetch aborts superseded same-scope fetches, isolates other scopes, and cancels unread bodies on stale/unmount', async () => {
    const refs = makeQueueRefs();

    let resolvePhotos1!: (res: Response) => void;
    let resolvePhotos2!: (res: Response) => void;
    let resolveClaims1!: (res: Response) => void;
    let photosCalls = 0;

    const stalePhotosMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: {
        ok: true,
        data: { photos: [{ ...SAMPLE_PHOTO, id: 'stale-photo' }] },
      },
    });
    const freshPhotosMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: {
        ok: true,
        data: { photos: [{ ...SAMPLE_PHOTO, id: 'fresh-photo' }] },
      },
    });
    const claimsMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: {
        ok: true,
        data: { claims: [SAMPLE_CLAIM] },
      },
    });

    const appliedPhotos: (readonly AdminPlacePhoto[])[] = [];
    const appliedClaims: (readonly AdminPlaceClaim[])[] = [];
    let photosLoading = false;
    let claimsLoading = false;

    const pPhotos1 = executeAdminModerationQueueFetch<AdminPlacePhoto>({
      scope: 'photos',
      url: '/api/v1/rate/admin/place-photos?filter=queue&limit=50',
      secret: 'sec-1',
      messages: MESSAGES,
      parseResponse: (res, signal) =>
        parseAdminModerationQueueResponse<AdminPlacePhoto>(
          res,
          'photos',
          MESSAGES,
          signal
        ),
      refs,
      callbacks: {
        setLoading: (v) => {
          photosLoading = v;
        },
        setQueueError: () => {},
        setItems: (items) => {
          appliedPhotos.push(items);
        },
        pruneSelection: () => {},
        setStatusNotice: () => {},
        lockWithError: () => {},
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        assert.ok(init?.signal instanceof AbortSignal);
        photosCalls += 1;
        return await new Promise<Response>((r) => {
          if (photosCalls === 1) resolvePhotos1 = r;
          else resolvePhotos2 = r;
        });
      }) as unknown as typeof fetch,
    });

    const photosController1 = refs.fetchAbortRef.current.photos;
    assert.ok(photosController1);

    // Start independent claims fetch: must NOT abort photosController1
    const pClaims1 = executeAdminModerationQueueFetch<AdminPlaceClaim>({
      scope: 'claims',
      url: '/api/v1/rate/admin/place-claims?status=pending&limit=50',
      secret: 'sec-1',
      messages: MESSAGES,
      parseResponse: (res, signal) =>
        parseAdminModerationQueueResponse<AdminPlaceClaim>(
          res,
          'claims',
          MESSAGES,
          signal
        ),
      refs,
      callbacks: {
        setLoading: (v) => {
          claimsLoading = v;
        },
        setQueueError: () => {},
        setItems: (items) => {
          appliedClaims.push(items);
        },
        pruneSelection: () => {},
        setStatusNotice: () => {},
        lockWithError: () => {},
      },
      fetchImpl: (async () =>
        await new Promise<Response>((r) => {
          resolveClaims1 = r;
        })) as unknown as typeof fetch,
    });
    const claimsController1 = refs.fetchAbortRef.current.claims;
    assert.ok(claimsController1);
    assert.equal(photosController1.signal.aborted, false);

    // Start second photos fetch: aborts photosController1, leaves claimsController1 untouched
    const pPhotos2 = executeAdminModerationQueueFetch<AdminPlacePhoto>({
      scope: 'photos',
      url: '/api/v1/rate/admin/place-photos?filter=reported&limit=50',
      secret: 'sec-1',
      messages: MESSAGES,
      parseResponse: (res, signal) =>
        parseAdminModerationQueueResponse<AdminPlacePhoto>(
          res,
          'photos',
          MESSAGES,
          signal
        ),
      refs,
      callbacks: {
        setLoading: (v) => {
          photosLoading = v;
        },
        setQueueError: () => {},
        setItems: (items) => {
          appliedPhotos.push(items);
        },
        pruneSelection: () => {},
        setStatusNotice: () => {},
        lockWithError: () => {},
      },
      fetchImpl: (async () => {
        photosCalls += 1;
        return await new Promise<Response>((r) => {
          resolvePhotos2 = r;
        });
      }) as unknown as typeof fetch,
    });
    assert.equal(photosController1.signal.aborted, true);
    assert.equal(claimsController1.signal.aborted, false);

    // Stale photos response resolves: body cancelled without json(), loading stays true
    resolvePhotos1(stalePhotosMock.response as unknown as Response);
    assert.equal(await pPhotos1, 'stale');
    assert.equal(stalePhotosMock.getCancelCalls(), 1);
    assert.equal(stalePhotosMock.getJsonCalls(), 0);
    assert.equal(photosLoading, true);

    // Fresh photos & claims resolve cleanly
    resolvePhotos2(freshPhotosMock.response as unknown as Response);
    resolveClaims1(claimsMock.response as unknown as Response);
    assert.equal(await pPhotos2, 'ok');
    assert.equal(await pClaims1, 'ok');
    assert.equal(photosLoading, false);
    assert.equal(claimsLoading, false);
    assert.equal(appliedPhotos.length, 1);
    assert.equal(appliedPhotos[0]?.[0]?.id, 'fresh-photo');
    assert.equal(appliedClaims.length, 1);
    assert.equal(appliedClaims[0]?.[0]?.id, SAMPLE_CLAIM.id);

    // Unmount before response resolves cancels unread body and suppresses all callbacks
    let resolveUnmounted!: (res: Response) => void;
    const unmountedMock = makeMockResponse({
      ok: true,
      status: 200,
      jsonValue: { ok: true, data: { businesses: [SAMPLE_BUSINESS] } },
    });
    let postUnmountCallbacks = 0;
    const pUnmounted = executeAdminModerationQueueFetch<AdminBusinessRow>({
      scope: 'businesses',
      url: '/api/v1/rate/admin/businesses?entity=businesses&status=pending&limit=50',
      secret: 'sec-1',
      messages: MESSAGES,
      parseResponse: (res, signal) =>
        parseAdminBusinessesQueueResponse<AdminBusinessRow>(
          res,
          'businesses',
          MESSAGES,
          signal
        ),
      refs,
      callbacks: {
        setLoading: () => {
          if (!refs.mountedRef.current) postUnmountCallbacks += 1;
        },
        setQueueError: () => {
          if (!refs.mountedRef.current) postUnmountCallbacks += 1;
        },
        setItems: () => {
          if (!refs.mountedRef.current) postUnmountCallbacks += 1;
        },
        pruneSelection: () => {
          if (!refs.mountedRef.current) postUnmountCallbacks += 1;
        },
        setStatusNotice: () => {
          if (!refs.mountedRef.current) postUnmountCallbacks += 1;
        },
        lockWithError: () => {
          postUnmountCallbacks += 1;
        },
      },
      fetchImpl: (async () =>
        await new Promise<Response>((r) => {
          resolveUnmounted = r;
        })) as unknown as typeof fetch,
    });
    refs.mountedRef.current = false;
    refs.sessionGenerationRef.current += 1;
    refs.fetchAbortRef.current.businesses?.abort();
    resolveUnmounted(unmountedMock.response as unknown as Response);
    assert.equal(await pUnmounted, 'stale');
    assert.equal(unmountedMock.getCancelCalls(), 1);
    assert.equal(unmountedMock.getJsonCalls(), 0);
    assert.equal(postUnmountCallbacks, 0);
  });

  test('executeAdminModerationUnlock enforces synchronous unlockingRef lock and generation ownership', async () => {
    const refs = {
      mountedRef: { current: true },
      sessionGenerationRef: { current: 1 },
      unlockingRef: { current: false },
    };

    let fetchQueuesCalls = 0;
    let resolveUnlock1!: (
      results: readonly ('ok' | 'auth_locked' | 'queue_error' | 'stale')[]
    ) => void;
    const unlockedSecrets: string[] = [];
    const unlockingStates: boolean[] = [];

    const p1 = executeAdminModerationUnlock({
      candidateSecret: '  secret-1  ',
      secretRequiredError: 'Required',
      refs,
      callbacks: {
        setUnlocking: (v) => unlockingStates.push(v),
        setAuthError: () => {},
        setStatusNotice: () => {},
        onUnlocked: (s) => unlockedSecrets.push(s),
        fetchQueues: async () => {
          fetchQueuesCalls += 1;
          return await new Promise((r) => {
            resolveUnlock1 = r;
          });
        },
      },
    });
    assert.equal(refs.unlockingRef.current, true);

    // Same-frame duplicate submit is rejected synchronously without calling fetchQueues again
    const dupOutcome = await executeAdminModerationUnlock({
      candidateSecret: 'secret-1',
      secretRequiredError: 'Required',
      refs,
      callbacks: {
        setUnlocking: (v) => unlockingStates.push(v),
        setAuthError: () => {},
        setStatusNotice: () => {},
        onUnlocked: (s) => unlockedSecrets.push(s),
        fetchQueues: async () => {
          fetchQueuesCalls += 1;
          return ['ok', 'ok', 'ok', 'ok'];
        },
      },
    });
    assert.equal(dupOutcome, 'locked');
    assert.equal(fetchQueuesCalls, 1);

    // Simulate lockWithError bumping generation and clearing unlockingRef, then a new gen-2 unlock starts
    refs.sessionGenerationRef.current += 1;
    refs.unlockingRef.current = false;

    let resolveUnlock2!: (
      results: readonly ('ok' | 'auth_locked' | 'queue_error' | 'stale')[]
    ) => void;
    const p2 = executeAdminModerationUnlock({
      candidateSecret: 'secret-2',
      secretRequiredError: 'Required',
      refs,
      callbacks: {
        setUnlocking: (v) => unlockingStates.push(v),
        setAuthError: () => {},
        setStatusNotice: () => {},
        onUnlocked: (s) => unlockedSecrets.push(s),
        fetchQueues: async () => {
          fetchQueuesCalls += 1;
          return await new Promise((r) => {
            resolveUnlock2 = r;
          });
        },
      },
    });
    assert.equal(refs.unlockingRef.current, true);

    // Stale gen-1 unlock finishes: must NOT unlock or clear gen-2's unlockingRef!
    resolveUnlock1(['ok', 'ok', 'ok', 'ok']);
    assert.equal(await p1, 'failed');
    assert.deepEqual(unlockedSecrets, []);
    assert.equal(refs.unlockingRef.current, true);

    // Gen-2 unlock finishes cleanly
    resolveUnlock2(['ok', 'queue_error', 'ok', 'ok']);
    assert.equal(await p2, 'unlocked');
    assert.deepEqual(unlockedSecrets, ['secret-2']);
    assert.equal(refs.unlockingRef.current, false);
    assert.equal(unlockingStates.at(-1), false);
  });

  test('executeAdminModerationSingleMutation enforces synchronous busyRef double-submit guard and session/mount isolation', async () => {
    const refs = {
      mountedRef: { current: true },
      sessionGenerationRef: { current: 1 },
      busyRef: { current: false },
      batchRunningRef: { current: false },
    };

    let requestCalls = 0;
    let resolveA!: (outcome: {
      readonly ok: boolean;
      readonly authLocked?: boolean;
      readonly error?: string;
    }) => void;
    let resolveB!: (outcome: {
      readonly ok: boolean;
      readonly authLocked?: boolean;
      readonly error?: string;
    }) => void;

    const busyEvents: (string | null)[] = [];
    const notices: (AdminModerationNotice | null)[] = [];
    let authLockedCalls = 0;
    let successCalls = 0;
    let refreshCalls = 0;

    // Start mutation A in gen 1
    const pA = executeAdminModerationSingleMutation({
      itemId: 'item-a',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs,
      callbacks: {
        setBusyId: (id) => busyEvents.push(id),
        setStatusNotice: (n) => notices.push(n),
        lockWithError: () => {
          authLockedCalls += 1;
        },
        executeRequest: async () => {
          requestCalls += 1;
          return await new Promise((r) => {
            resolveA = r;
          });
        },
        onSuccess: () => {
          successCalls += 1;
        },
        refreshQueue: async () => {
          refreshCalls += 1;
        },
      },
    });
    assert.equal(refs.busyRef.current, true);

    // Same-frame duplicate click is rejected synchronously without invoking executeRequest
    const dup = await executeAdminModerationSingleMutation({
      itemId: 'item-a',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs,
      callbacks: {
        setBusyId: (id) => busyEvents.push(id),
        setStatusNotice: (n) => notices.push(n),
        lockWithError: () => {
          authLockedCalls += 1;
        },
        executeRequest: async () => {
          requestCalls += 1;
          return { ok: true };
        },
        onSuccess: () => {
          successCalls += 1;
        },
        refreshQueue: async () => {
          refreshCalls += 1;
        },
      },
    });
    assert.equal(dup, 'locked');
    assert.equal(requestCalls, 1);

    // Simulate lockWithError bumping generation and resetting busyRef, then new mutation B starts in gen 2
    refs.sessionGenerationRef.current += 1;
    refs.busyRef.current = false;

    const pB = executeAdminModerationSingleMutation({
      itemId: 'item-b',
      activeSecret: 'sec-2',
      batchRunning: false,
      messages: MESSAGES,
      refs,
      callbacks: {
        setBusyId: (id) => busyEvents.push(id),
        setStatusNotice: (n) => notices.push(n),
        lockWithError: () => {
          authLockedCalls += 1;
        },
        executeRequest: async () => {
          requestCalls += 1;
          return await new Promise((r) => {
            resolveB = r;
          });
        },
        onSuccess: () => {
          successCalls += 1;
        },
        refreshQueue: async () => {
          refreshCalls += 1;
        },
      },
    });
    assert.equal(refs.busyRef.current, true);

    // Stale gen-1 mutation A settles with authLocked: must NOT lock gen 2, refresh, or clear B's busyRef!
    resolveA({
      ok: false,
      authLocked: true,
      error: MESSAGES.unauthorizedError,
    });
    assert.equal(await pA, 'stale');
    assert.equal(authLockedCalls, 0);
    assert.equal(successCalls, 0);
    assert.equal(refreshCalls, 0);
    assert.equal(refs.busyRef.current, true);
    assert.deepEqual([...busyEvents], ['item-a', 'item-b']);

    // Gen-2 mutation B settles cleanly
    resolveB({ ok: true });
    assert.equal(await pB, 'ok');
    assert.equal(successCalls, 1);
    assert.equal(refreshCalls, 1);
    assert.equal(refs.busyRef.current, false);
    assert.deepEqual([...busyEvents], ['item-a', 'item-b', null]);

    // Blocked when batchRunningRef is synchronously true
    refs.batchRunningRef.current = true;
    const blockedByBatch = await executeAdminModerationSingleMutation({
      itemId: 'item-c',
      activeSecret: 'sec-2',
      batchRunning: false,
      messages: MESSAGES,
      refs,
      callbacks: {
        setBusyId: (id) => busyEvents.push(id),
        setStatusNotice: (n) => notices.push(n),
        lockWithError: () => {
          authLockedCalls += 1;
        },
        executeRequest: async () => {
          requestCalls += 1;
          return { ok: true };
        },
        onSuccess: () => {
          successCalls += 1;
        },
        refreshQueue: async () => {
          refreshCalls += 1;
        },
      },
    });
    assert.equal(blockedByBatch, 'locked');
    assert.equal(requestCalls, 2);
    refs.batchRunningRef.current = false;

    // Unmount during in-flight mutation suppresses all React state updates and follow-up refresh
    let resolveUnmounted!: (outcome: { readonly ok: boolean }) => void;
    let postUnmountCalls = 0;
    const pUnmounted = executeAdminModerationSingleMutation({
      itemId: 'item-d',
      activeSecret: 'sec-2',
      batchRunning: false,
      messages: MESSAGES,
      refs,
      callbacks: {
        setBusyId: () => {
          if (!refs.mountedRef.current) postUnmountCalls += 1;
        },
        setStatusNotice: () => {
          if (!refs.mountedRef.current) postUnmountCalls += 1;
        },
        lockWithError: () => {
          postUnmountCalls += 1;
        },
        executeRequest: async () =>
          await new Promise((r) => {
            resolveUnmounted = r;
          }),
        onSuccess: () => {
          postUnmountCalls += 1;
        },
        refreshQueue: async () => {
          postUnmountCalls += 1;
        },
      },
    });
    refs.mountedRef.current = false;
    resolveUnmounted({ ok: true });
    assert.equal(await pUnmounted, 'stale');
    assert.equal(postUnmountCalls, 0);
  });

  test('PlaceModerationConsole.tsx wires all Wave 137 hardening tokens and satisfies security/hygiene invariants', () => {
    const src = readFileSync(consolePath, 'utf8');
    for (const token of [
      'cancelUnreadResponseBody',
      'isPlainRecord',
      'readSafeOwnProp',
      'safeIsArray',
      'stripLoneSurrogates',
      'CONTROL_CHARS_RE',
      'mountedRef',
      'fetchAbortRef',
      'unlockingRef',
      'businessBusyRef',
      'businessListingBusyRef',
      'photoBusyRef',
      'claimBusyRef',
      'mapAdminBusinessModerationError',
      'mapAdminBusinessListingModerationError',
      'executeAdminModerationQueueFetch',
      'executeAdminModerationUnlock',
      'executeAdminModerationSingleMutation',
    ]) {
      assert.ok(
        src.includes(token),
        `expected PlaceModerationConsole.tsx to include ${token}`
      );
    }

    assert.doesNotMatch(src, /\bif\s*\(\s*res\.status\s*===\s*503\s*\)/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);

    const fetchMatches = [...src.matchAll(/\bfetch\s*\(/g)];
    assert.ok(
      fetchMatches.length >= 5,
      `expected at least 5 fetch() calls, found ${fetchMatches.length}`
    );
    for (const match of fetchMatches) {
      const slice = src.slice(match.index ?? 0, (match.index ?? 0) + 420);
      assert.match(slice, /redirect:\s*'error'/);
      assert.match(slice, /cache:\s*'no-store'/);
    }
  });
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import BusinessDirectoryView, {
  isBusinessDirectoryJsonContentType,
  parseBusinessDirectoryEnvelope,
  requestBusinessDirectory,
  runBusinessDirectoryFetch,
  type BusinessDirectoryFetchControllerState,
} from '../BusinessDirectoryView';

const here = dirname(fileURLToPath(import.meta.url));
const componentSourcePath = join(here, '..', 'BusinessDirectoryView.tsx');

const SAMPLE_BUSINESS: PublicBusinessProfile = {
  id: '11111111-1111-4111-8111-111111115217',
  slug: 'cellphones-com-vn',
  name: 'CellphoneS Vietnam',
  legal_name: 'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor', 'service_provider'],
  country_code: 'VN',
  website_url: 'https://cellphones.com.vn',
  primary_domain: 'cellphones.com.vn',
  additional_domains: ['cellphones.vn'],
  logo_url: null,
  description: 'Authorized electronics retailer and warranty network.',
  verification_status: 'verified',
  domain_verified_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
  approved_listing_count: 14,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};

const SECOND_BUSINESS: PublicBusinessProfile = {
  ...SAMPLE_BUSINESS,
  id: '22222222-2222-4222-8222-222222225217',
  slug: 'vinfastauto-com',
  name: 'VinFast Auto',
  primary_type: 'manufacturer',
  business_roles: ['manufacturer', 'brand'],
  primary_domain: 'vinfastauto.com',
  website_url: 'https://vinfastauto.com',
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

interface MockResponseOptions {
  readonly status: number;
  readonly ok?: boolean;
  readonly contentType?: string | null;
  readonly omitHeaders?: boolean;
  readonly headersThrow?: boolean;
  readonly jsonImpl?: () => Promise<unknown>;
  readonly omitJson?: boolean;
  readonly jsonGetterThrows?: boolean;
  readonly onCancel?: () => void;
  readonly cancelThrows?: boolean;
  readonly cancelRejects?: boolean;
}

function createMockResponse(options: MockResponseOptions): Response {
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
        options.onCancel?.();
        if (options.cancelThrows) {
          throw new Error('sync cancel failure');
        }
        if (options.cancelRejects) {
          return Promise.reject(new Error('async cancel failure'));
        }
        return Promise.resolve();
      },
    },
  };

  if (options.jsonGetterThrows) {
    Object.defineProperty(res, 'json', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('json getter failure');
      },
    });
  } else if (!options.omitJson) {
    res.json =
      options.jsonImpl ??
      (async () => {
        throw new Error('json() must not be called');
      });
  }

  return res as unknown as Response;
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('isBusinessDirectoryJsonContentType (DOS/Rate#5217)', () => {
  it('accepts application/json and application/*+json with optional parameters', () => {
    for (const contentType of [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON; charset=UTF-8',
      'application/problem+json',
      'application/vnd.rate+json; charset=utf-8',
    ]) {
      assert.equal(
        isBusinessDirectoryJsonContentType(
          createMockResponse({ status: 200, contentType })
        ),
        true,
        `expected JSON content-type to be accepted: ${contentType}`
      );
    }
  });

  it('rejects non-JSON, missing, comma-joined, control-char, lone-surrogate, overlong, and throwing headers', () => {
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
      'application/json\u0000',
      'application/json; a=\uD800',
      'application/json; b=\uDC00',
      `application/json; p=${'a'.repeat(520)}`,
      '',
      null,
    ]) {
      assert.equal(
        isBusinessDirectoryJsonContentType(
          createMockResponse({ status: 200, contentType })
        ),
        false,
        `expected content-type to be rejected: ${String(contentType)}`
      );
    }

    assert.equal(
      isBusinessDirectoryJsonContentType(
        createMockResponse({ status: 200, omitHeaders: true })
      ),
      false
    );
    assert.equal(
      isBusinessDirectoryJsonContentType(
        createMockResponse({ status: 200, headersThrow: true })
      ),
      false
    );
    assert.equal(isBusinessDirectoryJsonContentType(null), false);
    assert.equal(isBusinessDirectoryJsonContentType(undefined), false);
  });
});

describe('requestBusinessDirectory status, header, and body cleanup (DOS/Rate#5217)', () => {
  it('rejects 204, 205, and non-2xx statuses before calling json() and cancels unread bodies', async () => {
    const rejectedCases: ReadonlyArray<{
      readonly label: string;
      readonly status: number;
      readonly ok?: boolean;
    }> = [
      { label: '204 No Content', status: 204, ok: true },
      { label: '205 Reset Content', status: 205, ok: true },
      { label: '100 Continue', status: 100, ok: true },
      { label: '199 non-2xx', status: 199, ok: true },
      { label: '300 Multiple Choices', status: 300, ok: true },
      { label: '302 Found', status: 302, ok: false },
      { label: '302 spoofed ok', status: 302, ok: true },
      { label: '304 Not Modified', status: 304, ok: false },
      { label: '400 Bad Request', status: 400, ok: false },
      { label: '401 Unauthorized', status: 401, ok: false },
      { label: '403 Forbidden', status: 403, ok: false },
      { label: '404 Not Found', status: 404, ok: false },
      { label: '429 Too Many Requests', status: 429, ok: false },
      { label: '500 Internal Server Error', status: 500, ok: false },
      { label: '503 Service Unavailable', status: 503, ok: false },
      { label: '200 with ok=false', status: 200, ok: false },
      { label: 'fractional status 200.5', status: 200.5, ok: true },
      { label: 'NaN status', status: Number.NaN, ok: true },
    ];

    for (const tc of rejectedCases) {
      let cancelCount = 0;
      let jsonCalls = 0;
      const result = await requestBusinessDirectory(
        'cellphones',
        'all',
        36,
        undefined,
        async () =>
          createMockResponse({
            status: tc.status,
            ok: tc.ok,
            contentType: 'application/json',
            onCancel: () => {
              cancelCount += 1;
            },
            jsonImpl: async () => {
              jsonCalls += 1;
              return { ok: true, data: { businesses: [], total: 0 } };
            },
          })
      );

      assert.deepEqual(
        result,
        { ok: false },
        `${tc.label}: must fail closed with { ok: false }`
      );
      assert.equal(
        cancelCount,
        1,
        `${tc.label}: must cancel unread response body once`
      );
      assert.equal(jsonCalls, 0, `${tc.label}: must never call json()`);
    }
  });

  it('rejects non-JSON, missing, malformed, and throwing Content-Type before calling json() and cancels unread bodies', async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly opts: Omit<MockResponseOptions, 'status'>;
    }> = [
      { label: 'missing headers', opts: { omitHeaders: true } },
      { label: 'null content-type', opts: { contentType: null } },
      { label: 'text/html', opts: { contentType: 'text/html; charset=utf-8' } },
      { label: 'text/plain', opts: { contentType: 'text/plain' } },
      {
        label: 'comma-joined',
        opts: { contentType: 'application/json, text/html' },
      },
      {
        label: 'control-char',
        opts: { contentType: 'application/json\r\nX-Foo: 1' },
      },
      {
        label: 'lone-surrogate',
        opts: { contentType: 'application/json; x=\uD800' },
      },
      {
        label: 'overlong',
        opts: { contentType: `application/json; p=${'x'.repeat(600)}` },
      },
      { label: 'throwing headers.get', opts: { headersThrow: true } },
    ];

    for (const tc of cases) {
      let cancelCount = 0;
      let jsonCalls = 0;
      const result = await requestBusinessDirectory(
        '',
        'all',
        36,
        undefined,
        async () =>
          createMockResponse({
            status: 200,
            ...tc.opts,
            onCancel: () => {
              cancelCount += 1;
            },
            jsonImpl: async () => {
              jsonCalls += 1;
              return { ok: true, data: { businesses: [], total: 0 } };
            },
          })
      );

      assert.deepEqual(result, { ok: false }, `${tc.label}: must fail closed`);
      assert.equal(
        cancelCount,
        1,
        `${tc.label}: must cancel unread response body once`
      );
      assert.equal(jsonCalls, 0, `${tc.label}: must never call json()`);
    }
  });

  it('handles malformed JSON, throwing json() getters/implementations, broken cancel(), network errors, and hostile Response objects', async () => {
    // 1. response.json() rejects (SyntaxError)
    let syntaxCancelCount = 0;
    const syntaxResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createMockResponse({
          status: 200,
          contentType: 'application/json',
          onCancel: () => {
            syntaxCancelCount += 1;
          },
          jsonImpl: async () => {
            throw new SyntaxError('Unexpected token < in JSON');
          },
        })
    );
    assert.deepEqual(syntaxResult, { ok: false });
    assert.equal(syntaxCancelCount, 1);

    // 2. response.json() throws synchronously
    let syncThrowCancelCount = 0;
    const syncThrowResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createMockResponse({
          status: 200,
          contentType: 'application/json',
          onCancel: () => {
            syncThrowCancelCount += 1;
          },
          jsonImpl: () => {
            throw new Error('sync json failure');
          },
        })
    );
    assert.deepEqual(syncThrowResult, { ok: false });
    assert.equal(syncThrowCancelCount, 1);

    // 3. response.json missing or throwing getter
    let missingJsonCancelCount = 0;
    const missingJsonResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createMockResponse({
          status: 200,
          contentType: 'application/json',
          omitJson: true,
          onCancel: () => {
            missingJsonCancelCount += 1;
          },
        })
    );
    assert.deepEqual(missingJsonResult, { ok: false });
    assert.equal(missingJsonCancelCount, 1);

    let throwingJsonGetterCancelCount = 0;
    const throwingJsonGetterResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createMockResponse({
          status: 200,
          contentType: 'application/json',
          jsonGetterThrows: true,
          onCancel: () => {
            throwingJsonGetterCancelCount += 1;
          },
        })
    );
    assert.deepEqual(throwingJsonGetterResult, { ok: false });
    assert.equal(throwingJsonGetterCancelCount, 1);

    // 4. body.cancel() throwing synchronously or rejecting asynchronously never bubbles
    const syncCancelErrResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createMockResponse({
          status: 500,
          contentType: 'application/json',
          cancelThrows: true,
        })
    );
    assert.deepEqual(syncCancelErrResult, { ok: false });

    const asyncCancelErrResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createMockResponse({
          status: 204,
          ok: true,
          contentType: 'application/json',
          cancelRejects: true,
        })
    );
    assert.deepEqual(asyncCancelErrResult, { ok: false });

    // 5. Response with throwing status getter cancels unread body and fails closed
    let throwingStatusCancelCount = 0;
    const throwingStatusResponse = {
      ok: true,
      body: {
        cancel: async () => {
          throwingStatusCancelCount += 1;
        },
      },
    };
    Object.defineProperty(throwingStatusResponse, 'status', {
      get() {
        throw new Error('status getter boom');
      },
    });
    const throwingStatusResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () => throwingStatusResponse as unknown as Response
    );
    assert.deepEqual(throwingStatusResult, { ok: false });
    assert.equal(throwingStatusCancelCount, 1);

    // 6. Revoked Proxy Response fails closed without throwing
    const { proxy: revokedResponse, revoke } = Proxy.revocable({}, {});
    revoke();
    const revokedResponseResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () => revokedResponse as unknown as Response
    );
    assert.deepEqual(revokedResponseResult, { ok: false });

    // 7. Network rejection fails closed with { ok: false } (not aborted)
    const networkErrResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () => {
        throw new TypeError('Failed to fetch');
      }
    );
    assert.deepEqual(networkErrResult, { ok: false });

    // 8. Null/undefined response fails closed
    const nullResponseResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () => null as unknown as Response
    );
    assert.deepEqual(nullResponseResult, { ok: false });
  });
});

describe('parseBusinessDirectoryEnvelope & hostile JSON payloads (DOS/Rate#5217)', () => {
  it('accepts valid full and minimal envelopes and defaults total only when omitted', () => {
    const full = parseBusinessDirectoryEnvelope({
      ok: true,
      data: {
        businesses: [SAMPLE_BUSINESS, SECOND_BUSINESS],
        total: 10,
      },
    });
    assert.deepEqual(full, {
      businesses: [SAMPLE_BUSINESS, SECOND_BUSINESS],
      total: 10,
    });

    const omittedTotal = parseBusinessDirectoryEnvelope({
      ok: true,
      data: {
        businesses: [SAMPLE_BUSINESS],
      },
    });
    assert.deepEqual(omittedTotal, {
      businesses: [SAMPLE_BUSINESS],
      total: 1,
    });

    const emptyNegZero = parseBusinessDirectoryEnvelope({
      ok: true,
      data: {
        businesses: [],
        total: -0,
      },
    });
    assert.ok(emptyNegZero !== null);
    assert.deepEqual(emptyNegZero.businesses, []);
    assert.equal(Object.is(emptyNegZero.total, 0), true);

    const minimal = parseBusinessDirectoryEnvelope({
      ok: true,
      data: {
        businesses: [
          {
            id: 'biz-minimal-1',
            slug: 'minimal-vn',
            name: 'Minimal VN',
          },
        ],
      },
    });
    assert.ok(minimal !== null);
    assert.equal(minimal.total, 1);
    assert.equal(minimal.businesses.length, 1);
    assert.equal(minimal.businesses[0]?.id, 'biz-minimal-1');
    assert.equal(minimal.businesses[0]?.slug, 'minimal-vn');
    assert.equal(minimal.businesses[0]?.name, 'Minimal VN');
    assert.equal(minimal.businesses[0]?.primary_type, 'other');
    assert.equal(minimal.businesses[0]?.verification_status, 'pending');
    assert.deepEqual(minimal.businesses[0]?.business_roles, []);
    assert.equal(minimal.businesses[0]?.approved_listing_count, 0);

    // Control characters inside name are normalized cleanly while empty-after-sanitization fails closed.
    const normalizedName = parseBusinessDirectoryEnvelope({
      ok: true,
      data: {
        businesses: [
          {
            id: 'biz-clean-name',
            slug: 'clean-name-vn',
            name: 'Acme\tRetail\nVN',
          },
        ],
      },
    });
    assert.ok(normalizedName !== null);
    assert.equal(normalizedName.businesses[0]?.name, 'Acme Retail VN');

    // Normalized minimal profile renders cleanly in SSR without throwing.
    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'en', messages: {} },
        React.createElement(BusinessDirectoryView, {
          locale: 'en',
          initialBusinesses: minimal.businesses,
          initialTotal: minimal.total,
        })
      )
    );
    assert.match(html, /data-testid="business-card-minimal-vn"/);
    assert.ok(html.includes('Minimal VN'));
  });

  it('rejects non-plain envelopes, non-true ok, missing/non-plain data, and non-array/sparse businesses', () => {
    class CustomEnvelope {
      ok = true;
      data = { businesses: [SAMPLE_BUSINESS], total: 1 };
    }
    class CustomData {
      businesses = [SAMPLE_BUSINESS];
      total = 1;
    }

    const sparseWithHole: unknown[] = [SAMPLE_BUSINESS];
    sparseWithHole[2] = SECOND_BUSINESS;
    const sparseEmpty = new Array(2);
    const delegatedEnvelope = Object.create({
      ok: true,
      data: { businesses: [SAMPLE_BUSINESS], total: 1 },
    });
    const delegatedData = Object.create({
      businesses: [SAMPLE_BUSINESS],
      total: 1,
    });
    const { proxy: revokedEnvelope, revoke: revokeEnvelope } = Proxy.revocable(
      { ok: true, data: { businesses: [], total: 0 } },
      {}
    );
    revokeEnvelope();
    const { proxy: revokedData, revoke: revokeData } = Proxy.revocable(
      { businesses: [], total: 0 },
      {}
    );
    revokeData();
    const { proxy: revokedBusinesses, revoke: revokeBusinesses } =
      Proxy.revocable([], {});
    revokeBusinesses();

    const invalidEnvelopes: ReadonlyArray<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['string', 'ok'],
      ['number', 42],
      ['array', []],
      ['Date', new Date()],
      ['Map', new Map()],
      ['class instance envelope', new CustomEnvelope()],
      ['delegated envelope', delegatedEnvelope],
      ['revoked Proxy envelope', revokedEnvelope],
      ['ok=false', { ok: false, data: { businesses: [], total: 0 } }],
      ['ok=1', { ok: 1, data: { businesses: [], total: 0 } }],
      ['ok="true"', { ok: 'true', data: { businesses: [], total: 0 } }],
      ['missing ok', { data: { businesses: [], total: 0 } }],
      ['missing data', { ok: true }],
      ['null data', { ok: true, data: null }],
      ['array data', { ok: true, data: [] }],
      ['class instance data', { ok: true, data: new CustomData() }],
      ['delegated data', { ok: true, data: delegatedData }],
      ['revoked Proxy data', { ok: true, data: revokedData }],
      ['missing businesses', { ok: true, data: { total: 0 } }],
      ['null businesses', { ok: true, data: { businesses: null, total: 0 } }],
      ['object businesses', { ok: true, data: { businesses: {}, total: 0 } }],
      ['string businesses', { ok: true, data: { businesses: '[]', total: 0 } }],
      [
        'revoked Proxy businesses',
        { ok: true, data: { businesses: revokedBusinesses, total: 0 } },
      ],
      [
        'sparse businesses with hole',
        { ok: true, data: { businesses: sparseWithHole, total: 3 } },
      ],
      [
        'sparse empty array',
        { ok: true, data: { businesses: sparseEmpty, total: 2 } },
      ],
    ];

    for (const [label, payload] of invalidEnvelopes) {
      assert.equal(
        parseBusinessDirectoryEnvelope(payload),
        null,
        `${label}: must be rejected`
      );
    }
  });

  it('rejects invalid business entries and invalid total values', () => {
    class CustomBusiness {
      id = 'c1';
      slug = 'custom';
      name = 'Custom';
    }
    const delegatedBusiness = Object.create({
      id: 'd1',
      slug: 'delegated',
      name: 'Delegated',
    });
    const { proxy: revokedEntry, revoke: revokeEntry } = Proxy.revocable(
      { id: 'r1', slug: 'revoked', name: 'Revoked' },
      {}
    );
    revokeEntry();

    const invalidEntries: ReadonlyArray<[string, unknown]> = [
      ['null entry', null],
      ['primitive entry', 'biz'],
      ['array entry', ['id', 'slug', 'name']],
      ['class instance entry', new CustomBusiness()],
      ['delegated entry', delegatedBusiness],
      ['revoked Proxy entry', revokedEntry],
      ['missing id', { slug: 'a', name: 'A' }],
      ['empty id', { id: '', slug: 'a', name: 'A' }],
      ['whitespace id', { id: '   ', slug: 'a', name: 'A' }],
      ['numeric id', { id: 123, slug: 'a', name: 'A' }],
      ['control char id', { id: 'a\u0000b', slug: 'a', name: 'A' }],
      ['lone surrogate id', { id: 'a\uD800', slug: 'a', name: 'A' }],
      ['missing slug', { id: '1', name: 'A' }],
      ['empty slug', { id: '1', slug: '  ', name: 'A' }],
      ['missing name', { id: '1', slug: 'a' }],
      ['empty name', { id: '1', slug: 'a', name: '' }],
      ['control-char-only name', { id: '1', slug: 'a', name: '\r\n\t\u0000' }],
      ['lone-surrogate-only name', { id: '1', slug: 'a', name: '\uDC00' }],
    ];

    for (const [label, entry] of invalidEntries) {
      assert.equal(
        parseBusinessDirectoryEnvelope({
          ok: true,
          data: { businesses: [SAMPLE_BUSINESS, entry], total: 2 },
        }),
        null,
        `entry (${label}): must fail closed`
      );
    }

    const invalidTotals: ReadonlyArray<[string, unknown]> = [
      ['negative total', -1],
      ['fractional total', 1.5],
      ['NaN total', Number.NaN],
      ['Infinity total', Number.POSITIVE_INFINITY],
      ['-Infinity total', Number.NEGATIVE_INFINITY],
      ['unsafe integer total', Number.MAX_SAFE_INTEGER + 1],
      ['total < businesses.length', 1],
      ['string total', '2'],
      ['null total', null],
      ['explicit own undefined total', undefined],
      ['boolean total', true],
    ];

    for (const [label, total] of invalidTotals) {
      assert.equal(
        parseBusinessDirectoryEnvelope({
          ok: true,
          data: {
            businesses: [SAMPLE_BUSINESS, SECOND_BUSINESS],
            total,
          },
        }),
        null,
        `total (${label}): must fail closed`
      );
    }
  });

  it('fails closed on throwing getters at every envelope level and resists prototype pollution', async () => {
    const throwingOk = {};
    Object.defineProperty(throwingOk, 'ok', {
      enumerable: true,
      get() {
        throw new Error('ok getter boom');
      },
    });
    assert.equal(parseBusinessDirectoryEnvelope(throwingOk), null);

    const throwingData = { ok: true };
    Object.defineProperty(throwingData, 'data', {
      enumerable: true,
      get() {
        throw new Error('data getter boom');
      },
    });
    assert.equal(parseBusinessDirectoryEnvelope(throwingData), null);

    const throwingBusinesses = {};
    Object.defineProperty(throwingBusinesses, 'businesses', {
      enumerable: true,
      get() {
        throw new Error('businesses getter boom');
      },
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({ ok: true, data: throwingBusinesses }),
      null
    );

    const throwingTotal = { businesses: [SAMPLE_BUSINESS] };
    Object.defineProperty(throwingTotal, 'total', {
      enumerable: true,
      get() {
        throw new Error('total getter boom');
      },
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({ ok: true, data: throwingTotal }),
      null
    );

    const throwingIndexArray: unknown[] = [SAMPLE_BUSINESS];
    Object.defineProperty(throwingIndexArray, '0', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('index 0 getter boom');
      },
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: throwingIndexArray, total: 1 },
      }),
      null
    );

    const throwingEntryProp = { ...SAMPLE_BUSINESS };
    Object.defineProperty(throwingEntryProp, 'description', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('description getter boom');
      },
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: [throwingEntryProp], total: 1 },
      }),
      null
    );

    const throwingRolesEntry = { ...SAMPLE_BUSINESS };
    Object.defineProperty(throwingRolesEntry, 'business_roles', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('business_roles getter boom');
      },
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: [throwingRolesEntry], total: 1 },
      }),
      null
    );

    // End-to-end through requestBusinessDirectory
    const throwingResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createMockResponse({
          status: 200,
          contentType: 'application/json',
          jsonImpl: async () => ({ ok: true, data: throwingTotal }),
        })
    );
    assert.deepEqual(throwingResult, { ok: false });

    // Prototype pollution check: inherited ok/total/id must never be trusted
    const proto = Object.prototype as Record<string, unknown>;
    const hadTotal = Object.hasOwn(proto, 'total');
    const prevTotal = proto.total;
    const hadOk = Object.hasOwn(proto, 'ok');
    const prevOk = proto.ok;
    try {
      Object.defineProperty(proto, 'total', {
        configurable: true,
        writable: true,
        value: 9999,
      });
      Object.defineProperty(proto, 'ok', {
        configurable: true,
        writable: true,
        value: true,
      });

      assert.equal(
        parseBusinessDirectoryEnvelope({
          data: { businesses: [SAMPLE_BUSINESS] },
        }),
        null,
        'inherited Object.prototype.ok must be ignored'
      );

      const parsedWithInheritedTotal = parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: [SAMPLE_BUSINESS] },
      });
      assert.ok(parsedWithInheritedTotal !== null);
      assert.equal(
        parsedWithInheritedTotal.total,
        1,
        'inherited Object.prototype.total must be ignored and defaulted to rows.length'
      );
    } finally {
      if (hadTotal) {
        proto.total = prevTotal;
      } else {
        delete proto.total;
      }
      if (hadOk) {
        proto.ok = prevOk;
      } else {
        delete proto.ok;
      }
    }
  });
});

describe('requestBusinessDirectory & runBusinessDirectoryFetch abort and race safety (DOS/Rate#5217)', () => {
  it('short-circuits pre-aborted signals without calling fetchImpl', async () => {
    const controller = new AbortController();
    controller.abort();
    let fetchCalls = 0;

    const result = await requestBusinessDirectory(
      'cellphones',
      'all',
      36,
      controller.signal,
      async () => {
        fetchCalls += 1;
        return createMockResponse({
          status: 200,
          contentType: 'application/json',
        });
      }
    );

    assert.deepEqual(result, { ok: false, aborted: true });
    assert.equal(fetchCalls, 0);
  });

  it('cancels unread body and skips json() when aborted while fetch is in flight', async () => {
    const controller = new AbortController();
    const pendingFetch = createDeferred<Response>();
    let cancelCount = 0;
    let jsonCalls = 0;

    const resultPromise = requestBusinessDirectory(
      'vinfast',
      'manufacturer_brand',
      36,
      controller.signal,
      async () => pendingFetch.promise
    );

    controller.abort();
    pendingFetch.resolve(
      createMockResponse({
        status: 200,
        contentType: 'application/json',
        onCancel: () => {
          cancelCount += 1;
        },
        jsonImpl: async () => {
          jsonCalls += 1;
          return { ok: true, data: { businesses: [], total: 0 } };
        },
      })
    );

    const result = await resultPromise;
    assert.deepEqual(result, { ok: false, aborted: true });
    assert.equal(cancelCount, 1);
    assert.equal(jsonCalls, 0);
  });

  it('cancels unread body and resolves aborted immediately when signal aborts during stalled json()', async () => {
    const controller = new AbortController();
    const pendingJson = createDeferred<unknown>();
    let cancelCount = 0;

    const resultPromise = requestBusinessDirectory(
      'cellphones',
      'all',
      36,
      controller.signal,
      async () =>
        createMockResponse({
          status: 200,
          contentType: 'application/json',
          onCancel: () => {
            cancelCount += 1;
          },
          jsonImpl: () => pendingJson.promise,
        })
    );

    // Yield a microtask so requestBusinessDirectory enters response.json().
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();

    const result = await resultPromise;
    assert.deepEqual(result, { ok: false, aborted: true });
    assert.equal(cancelCount, 1);

    // Rejecting the abandoned json() promise later must not cause an unhandled rejection.
    pendingJson.reject(new Error('late stream error'));
    await Promise.resolve();
  });

  it('preserves loading and state across rapid filter switches and suppresses superseded aborts', async () => {
    const firstFetch = createDeferred<Response>();
    const secondFetch = createDeferred<Response>();
    let firstBodyCancelled = 0;
    let firstAborted = false;
    let callIndex = 0;

    const loadingHistory: boolean[] = [];
    const errorHistory: Array<string | null> = [];
    let currentBusinesses: readonly PublicBusinessProfile[] = [SAMPLE_BUSINESS];
    let currentTotal = 1;

    const state: BusinessDirectoryFetchControllerState = {
      requestSeq: 0,
      abortController: null,
      pendingLiveSync: true,
    };

    const mockFetchImpl: typeof fetch = async (_url, init) => {
      const idx = callIndex;
      callIndex += 1;
      if (idx === 0) {
        init?.signal?.addEventListener('abort', () => {
          firstAborted = true;
        });
        return firstFetch.promise;
      }
      return secondFetch.promise;
    };

    // Start request #1 (slow)
    const p1 = runBusinessDirectoryFetch({
      query: 'first',
      group: 'seller_distributor',
      errorLabel: 'Load failed',
      state,
      setLoading: (v) => loadingHistory.push(v),
      setErrorMessage: (v) => errorHistory.push(v),
      setBusinesses: (v) => {
        currentBusinesses = v;
      },
      setTotal: (v) => {
        currentTotal = v;
      },
      fetchImpl: mockFetchImpl,
    });

    // Rapidly switch filter to request #2 before request #1 settles
    const p2 = runBusinessDirectoryFetch({
      query: 'second',
      group: 'manufacturer_brand',
      errorLabel: 'Load failed',
      state,
      setLoading: (v) => loadingHistory.push(v),
      setErrorMessage: (v) => errorHistory.push(v),
      setBusinesses: (v) => {
        currentBusinesses = v;
      },
      setTotal: (v) => {
        currentTotal = v;
      },
      fetchImpl: mockFetchImpl,
    });

    assert.equal(
      firstAborted,
      true,
      'request #1 signal must be aborted when request #2 starts'
    );

    // Request #1 resolves late with a response; it must cancel its unread body
    // and must NOT flash an error or flip loading to false while request #2 is active.
    firstFetch.resolve(
      createMockResponse({
        status: 500,
        ok: false,
        contentType: 'application/json',
        onCancel: () => {
          firstBodyCancelled += 1;
        },
      })
    );
    await p1;

    assert.equal(firstBodyCancelled, 1);
    assert.deepEqual(
      loadingHistory,
      [true, true],
      'aborted request #1 must not clear loading while request #2 is pending'
    );
    assert.deepEqual(
      errorHistory,
      [null, null],
      'aborted request #1 must never flash an error banner'
    );
    assert.equal(state.pendingLiveSync, true);

    // Request #2 succeeds cleanly.
    secondFetch.resolve(
      createMockResponse({
        status: 200,
        contentType: 'application/json',
        jsonImpl: async () => ({
          ok: true,
          data: {
            businesses: [SECOND_BUSINESS],
            total: 1,
          },
        }),
      })
    );
    await p2;

    assert.deepEqual(loadingHistory, [true, true, false]);
    assert.deepEqual(errorHistory, [null, null]);
    assert.equal(state.pendingLiveSync, false);
    assert.equal(state.abortController, null);
    assert.deepEqual(
      currentBusinesses.map((b) => b.slug),
      ['vinfastauto-com']
    );
    assert.equal(currentTotal, 1);
  });

  it('does not mutate state or flash errors after unmount abort, and surfaces real failures cleanly', async () => {
    const pendingFetch = createDeferred<Response>();
    let cancelCount = 0;
    let mutationsAfterUnmount = 0;

    const state: BusinessDirectoryFetchControllerState = {
      requestSeq: 0,
      abortController: null,
      pendingLiveSync: false,
    };

    let unmounted = false;
    const p = runBusinessDirectoryFetch({
      query: 'unmount-test',
      group: 'all',
      errorLabel: 'Load failed',
      state,
      setLoading: () => {
        if (unmounted) mutationsAfterUnmount += 1;
      },
      setErrorMessage: () => {
        if (unmounted) mutationsAfterUnmount += 1;
      },
      setBusinesses: () => {
        if (unmounted) mutationsAfterUnmount += 1;
      },
      setTotal: () => {
        if (unmounted) mutationsAfterUnmount += 1;
      },
      fetchImpl: async () => pendingFetch.promise,
    });

    // Simulate component unmount cleanup
    unmounted = true;
    state.requestSeq += 1;
    state.abortController?.abort();
    state.abortController = null;

    pendingFetch.resolve(
      createMockResponse({
        status: 200,
        contentType: 'application/json',
        onCancel: () => {
          cancelCount += 1;
        },
        jsonImpl: async () => ({
          ok: true,
          data: { businesses: [SECOND_BUSINESS], total: 1 },
        }),
      })
    );
    await p;

    assert.equal(cancelCount, 1);
    assert.equal(
      mutationsAfterUnmount,
      0,
      'unmounted request must perform zero state mutations'
    );

    // Unsolicited AbortError thrown while the current signal is NOT aborted surfaces the error banner
    // instead of silently leaving stale results under the newly selected filter.
    const unsolicitedAbortErrors: Array<string | null> = [];
    const unsolicitedAbortLoading: boolean[] = [];
    await runBusinessDirectoryFetch({
      query: 'unsolicited-abort-throw',
      group: 'all',
      errorLabel: 'Load failed',
      state,
      setLoading: (v) => unsolicitedAbortLoading.push(v),
      setErrorMessage: (v) => unsolicitedAbortErrors.push(v),
      setBusinesses: () => {},
      setTotal: () => {},
      requestImpl: async () => {
        throw new DOMException('Aborted', 'AbortError');
      },
    });
    assert.deepEqual(unsolicitedAbortErrors, [null, 'Load failed']);
    assert.deepEqual(unsolicitedAbortLoading, [true, false]);

    // AbortError thrown AFTER the active controller was aborted is suppressed cleanly.
    const expectedAbortErrors: Array<string | null> = [];
    await runBusinessDirectoryFetch({
      query: 'expected-abort-throw',
      group: 'all',
      errorLabel: 'Load failed',
      state,
      setLoading: () => {},
      setErrorMessage: (v) => expectedAbortErrors.push(v),
      setBusinesses: () => {},
      setTotal: () => {},
      requestImpl: async () => {
        state.abortController?.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    });
    assert.deepEqual(expectedAbortErrors, [null]);

    // Real 503 failure surfaces localized errorLabel and clears loading.
    const realErrors: Array<string | null> = [];
    const realLoading: boolean[] = [];
    await runBusinessDirectoryFetch({
      query: 'real-failure',
      group: 'all',
      errorLabel: 'Load failed',
      state,
      setLoading: (v) => realLoading.push(v),
      setErrorMessage: (v) => realErrors.push(v),
      setBusinesses: () => {},
      setTotal: () => {},
      fetchImpl: async () =>
        createMockResponse({
          status: 503,
          ok: false,
          contentType: 'application/json',
        }),
    });
    assert.deepEqual(realErrors, [null, 'Load failed']);
    assert.deepEqual(realLoading, [true, false]);
  });

  it('preserves backwards-compatible positional args and enforces redirect: error and cache: no-store', async () => {
    const captured: Array<{
      url: string;
      method: string | undefined;
      cache: RequestCache | undefined;
      redirect: RequestRedirect | undefined;
      hasSignal: boolean;
    }> = [];

    const controller = new AbortController();
    const result = await requestBusinessDirectory(
      'cellphones',
      'seller_distributor',
      24,
      controller.signal,
      async (input, init) => {
        captured.push({
          url: String(input),
          method: init?.method,
          cache: init?.cache,
          redirect: init?.redirect,
          hasSignal:
            init?.signal instanceof AbortSignal &&
            init.signal !== controller.signal,
        });
        return createMockResponse({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          jsonImpl: async () => ({
            ok: true,
            data: { businesses: [SAMPLE_BUSINESS], total: 1 },
          }),
        });
      }
    );

    assert.equal(result.ok, true);
    assert.equal(captured.length, 1);
    assert.equal(
      captured[0]?.url,
      '/api/v1/rate/businesses?q=cellphones&role=seller&role=distributor&limit=24'
    );
    assert.equal(captured[0]?.method, 'GET');
    assert.equal(captured[0]?.cache, 'no-store');
    assert.equal(captured[0]?.redirect, 'error');
    assert.equal(captured[0]?.hasSignal, true);

    const src = readFileSync(componentSourcePath, 'utf8');
    assert.match(src, /cancelUnreadResponseBody/);
    assert.match(src, /cache:\s*'no-store'/);
    assert.match(src, /redirect:\s*'error'/);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
    assert.doesNotMatch(src, /\bconsole\.(?:log|debug|info|warn|error)\b/);
  });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  resetPlacePhotosTestOverrides,
  setPlacePhotosTestOverrides,
} from '../place-photos';
import {
  REVIEWER_PROFILE_PUBLIC_SELECT,
  computeRankProgress,
  getExpertClaimAvailabilityResult,
  getPublicReviewerProfile,
  identityLevelKey,
  initiateExpertClaim,
  isExpertClaimEnabled,
  isMissingReviewerSchemaError,
  isValidReviewerSlug,
  resetReviewerProfilesTestOverrides,
  resolveReviewWeight,
  setReviewerProfilesTestOverrides,
} from '../reviewer-profiles';

test('isValidReviewerSlug accepts clean slugs and rejects invalid/unsafe inputs', () => {
  assert.equal(isValidReviewerSlug('minh-khoa'), true);
  assert.equal(isValidReviewerSlug('rtings'), true);
  assert.equal(isValidReviewerSlug('a1-b2-c3'), true);
  assert.equal(isValidReviewerSlug('a'.repeat(80)), true);

  assert.equal(isValidReviewerSlug(''), false);
  assert.equal(isValidReviewerSlug('a'.repeat(81)), false);
  assert.equal(isValidReviewerSlug('Minh-Khoa'), false);
  assert.equal(isValidReviewerSlug('minh_khoa'), false);
  assert.equal(isValidReviewerSlug('-leading'), false);
  assert.equal(isValidReviewerSlug('trailing-'), false);
  assert.equal(isValidReviewerSlug('double--dash'), false);
  assert.equal(isValidReviewerSlug('has space'), false);
  assert.equal(isValidReviewerSlug('__proto__'), false);
  assert.equal(isValidReviewerSlug('constructor'), false);
  assert.equal(isValidReviewerSlug('bad\nslug'), false);
  assert.equal(isValidReviewerSlug(null), false);
  assert.equal(isValidReviewerSlug(123), false);
});

test('computeRankProgress maps Trust XP across bronze..diamond tiers', () => {
  const bronze = computeRankProgress(0);
  assert.equal(bronze.tier, 'bronze');
  assert.equal(bronze.nextTier, 'silver');
  assert.equal(bronze.level, 1);
  assert.equal(bronze.nextThreshold, 500);
  assert.equal(bronze.percentage, 0);

  const silver = computeRankProgress(750);
  assert.equal(silver.tier, 'silver');
  assert.equal(silver.nextTier, 'gold');
  assert.equal(silver.nextThreshold, 1500);

  const gold = computeRankProgress(4280);
  assert.equal(gold.tier, 'gold');
  assert.equal(gold.nextTier, 'platinum');
  assert.equal(gold.nextThreshold, 5000);
  assert.equal(gold.xpToNext, 720);
  assert.equal(gold.percentage, 85.6);

  const platinum = computeRankProgress(6000);
  assert.equal(platinum.tier, 'platinum');
  assert.equal(platinum.nextTier, 'diamond');
  assert.equal(platinum.nextThreshold, 12000);

  const diamond = computeRankProgress(15000);
  assert.equal(diamond.tier, 'diamond');
  assert.equal(diamond.nextTier, null);
  assert.equal(diamond.nextThreshold, null);
  assert.equal(diamond.percentage, 100);
  assert.ok(diamond.level >= 25);

  const invalid = computeRankProgress(Number.NaN);
  assert.equal(invalid.tier, 'bronze');
  assert.equal(invalid.trustXp, 0);
});

test('resolveReviewWeight returns 1.0x / 1.5x / 2.5x / 3.0x by rank and verification', () => {
  assert.equal(resolveReviewWeight('bronze', false), 1.0);
  assert.equal(resolveReviewWeight('bronze', true), 2.5);
  assert.equal(resolveReviewWeight('silver', false), 1.5);
  assert.equal(resolveReviewWeight('silver', true), 2.5);
  assert.equal(resolveReviewWeight('gold', false), 1.5);
  assert.equal(resolveReviewWeight('gold', true), 3.0);
  assert.equal(resolveReviewWeight('platinum', true), 3.0);
  assert.equal(resolveReviewWeight('diamond', true), 3.0);
});

test('identityLevelKey maps 0..3 safely', () => {
  assert.equal(identityLevelKey(0), 'unverified');
  assert.equal(identityLevelKey(1), 'email');
  assert.equal(identityLevelKey(2), 'phone');
  assert.equal(identityLevelKey(3), 'vneid');
  assert.equal(identityLevelKey(9), 'vneid');
  assert.equal(identityLevelKey(-1), 'unverified');
  assert.equal(identityLevelKey(Number.NaN), 'unverified');
});

test('STRICT PRIVACY: public select never touches user_id or reviewer_profile_bindings', async () => {
  assert.equal(REVIEWER_PROFILE_PUBLIC_SELECT.includes('user_id'), false);
  assert.equal(
    REVIEWER_PROFILE_PUBLIC_SELECT.includes('reviewer_profile_bindings'),
    false
  );

  const queriedTables: string[] = [];
  const mockClient = {
    from(table: string) {
      queriedTables.push(table);
      if (table === 'reviewer_profiles') {
        return {
          select(cols: string) {
            assert.equal(cols.includes('user_id'), false);
            return {
              eq() {
                return {
                  eq() {
                    return {
                      async limit() {
                        return {
                          data: [
                            {
                              id: 'prof-1',
                              slug: 'minh-khoa',
                              display_name: 'Minh Khoa N.',
                              avatar_url: null,
                              bio: 'Tech reviewer',
                              profile_kind: 'rate_member',
                              identity_level: 2,
                              expert_source_id: null,
                              trust_xp: 4280,
                              level: 14,
                              rank_tier: 'gold',
                              created_at: '2026-10-01T00:00:00Z',
                              // Even if a rogue mock returned user_id, public object must not expose it
                              user_id: 'secret-user-uuid',
                            },
                          ],
                          error: null,
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            eq() {
              return {
                async limit() {
                  return { data: [], error: null };
                },
              };
            },
          };
        },
      };
    },
  };

  const profile = await getPublicReviewerProfile('minh-khoa', {
    client: mockClient,
  });
  assert.ok(profile);
  assert.equal(profile.slug, 'minh-khoa');
  assert.equal(profile.rankTier, 'gold');
  assert.equal(profile.identityLevelKey, 'phone');
  assert.equal(queriedTables.includes('reviewer_profile_bindings'), false);
  assert.equal('user_id' in profile, false);
  assert.equal(JSON.stringify(profile).includes('secret-user-uuid'), false);
});

test('fail-open when reviewer_profiles does not exist (PGRST205) and falls back to expert_sources', async () => {
  assert.equal(isMissingReviewerSchemaError({ code: 'PGRST205' }), true);
  assert.equal(isMissingReviewerSchemaError({ code: '42P01' }), true);
  assert.equal(isMissingReviewerSchemaError({ status: 404 }), true);

  const citationFilters: Array<[string, unknown]> = [];
  let citationSelectOpts: unknown = null;

  const mockClient = {
    from(table: string) {
      if (table === 'reviewer_profiles') {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      async limit() {
                        return {
                          data: null,
                          error: {
                            code: 'PGRST205',
                            message:
                              'Could not find the table rate.reviewer_profiles in the schema cache',
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'expert_sources') {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      async limit() {
                        return {
                          data: [
                            {
                              id: 'src-rtings',
                              slug: 'rtings',
                              name: 'RTINGS.com',
                              domain: 'rtings.com',
                              source_kind: 'lab_benchmark',
                              is_active: true,
                            },
                          ],
                          error: null,
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      return {
        select(_cols: string, opts?: unknown) {
          citationSelectOpts = opts ?? null;
          return {
            eq(col1: string, val1: unknown) {
              citationFilters.push([col1, val1]);
              return {
                eq(col2: string, val2: unknown) {
                  citationFilters.push([col2, val2]);
                  return {
                    order() {
                      return {
                        async limit() {
                          return {
                            data: [
                              {
                                id: 'cit-1',
                                source_url: 'https://www.rtings.com/phone/test',
                                normalized_score_5: 4.4,
                                tested_variant_note: '256GB',
                                published_at: '2026-11-01T00:00:00Z',
                                master_products: {
                                  name: 'Apple iPhone 18 Pro Max',
                                  slug: 'apple-iphone-18-pro-max',
                                  category_slug: 'smartphones',
                                },
                              },
                            ],
                            error: null,
                            count: 42,
                          };
                        },
                      };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const profile = await getPublicReviewerProfile('rtings', {
    client: mockClient,
  });
  assert.ok(profile);
  assert.equal(profile.profileKind, 'external_expert');
  assert.equal(profile.displayName, 'RTINGS.com');
  assert.equal(profile.expertSource?.domain, 'rtings.com');
  assert.equal(profile.expertSource?.citationCount, 42);
  assert.equal(profile.recentExpertScores.length, 1);
  assert.equal(profile.recentExpertScores[0]?.score10, 8.8);
  assert.deepEqual(citationSelectOpts, { count: 'exact' });
  assert.deepEqual(citationFilters, [
    ['source_id', 'src-rtings'],
    ['status', 'published'],
  ]);
});

test('fail-open returns null when all tables are missing', async () => {
  const missingClient = {
    from() {
      return {
        select() {
          return {
            eq() {
              return {
                eq() {
                  return {
                    async limit() {
                      return { data: null, error: { code: '42P01' } };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const result = await getPublicReviewerProfile('unknown-slug', {
    client: missingClient,
  });
  assert.equal(result, null);
});

test('initiateExpertClaim validates input and fails open with 503 when claim table is missing', async () => {
  const expertPublicClient = {
    from(table: string) {
      if (table === 'expert_sources') {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      async limit() {
                        return {
                          data: [
                            {
                              id: 'src-rtings',
                              slug: 'rtings',
                              name: 'RTINGS.com',
                              domain: 'rtings.com',
                              source_kind: 'lab_benchmark',
                              is_active: true,
                            },
                          ],
                          error: null,
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            eq() {
              return {
                eq() {
                  return {
                    async limit() {
                      return { data: null, error: { code: 'PGRST205' } };
                    },
                    order() {
                      return {
                        async limit() {
                          return { data: [], error: null };
                        },
                      };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const forbiddenCallerRateClient = {
    from(table: string) {
      throw new Error(
        `FORBIDDEN: caller.rateClient.from(${table}) must not be used for expert claim writes`
      );
    },
  };

  const caller = {
    userId: 'user-1',
    rateClient: forbiddenCallerRateClient as never,
  };

  const adminMissingTable = {
    from() {
      return {
        insert() {
          return {
            select() {
              return {
                async single() {
                  return { data: null, error: { code: 'PGRST205' } };
                },
              };
            },
          };
        },
      };
    },
  };

  const badMethod = await initiateExpertClaim(
    caller,
    'rtings',
    { method: 'invalid' },
    { publicClient: expertPublicClient, adminClient: adminMissingTable }
  );
  assert.equal(badMethod.status, 400);

  const mismatchDomain = await initiateExpertClaim(
    caller,
    'rtings',
    { method: 'email_domain', contactEmail: 'editor@other.com' },
    { publicClient: expertPublicClient, adminClient: adminMissingTable }
  );
  assert.equal(mismatchDomain.status, 400);
  assert.equal(mismatchDomain.code, 'DOMAIN_MISMATCH');

  const unconfiguredAdmin = await initiateExpertClaim(
    caller,
    'rtings',
    { method: 'email_domain', contactEmail: 'editor@rtings.com' },
    { publicClient: expertPublicClient, adminClient: null }
  );
  assert.equal(unconfiguredAdmin.ok, false);
  assert.equal(unconfiguredAdmin.status, 503);
  assert.equal(unconfiguredAdmin.code, 'CLAIM_SCHEMA_PENDING');

  const pendingSchema = await initiateExpertClaim(
    caller,
    'rtings',
    { method: 'email_domain', contactEmail: 'editor@rtings.com' },
    {
      publicClient: expertPublicClient,
      adminClient: adminMissingTable,
      flagEnabled: true,
    }
  );
  assert.equal(pendingSchema.ok, false);
  assert.equal(pendingSchema.status, 503);
  assert.equal(pendingSchema.code, 'CLAIM_SCHEMA_PENDING');

  let insertedPayload: Record<string, unknown> | null = null;
  const adminSuccess = {
    from(table: string) {
      assert.equal(table, 'expert_claim_requests');
      return {
        insert(payload: Record<string, unknown>) {
          insertedPayload = payload;
          return {
            select() {
              return {
                async single() {
                  return {
                    data: {
                      id: 'claim-123',
                      created_at: '2026-12-10T01:00:00Z',
                    },
                    error: null,
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  // Even if table exists, disabled rollout flag must fail closed with 503 without inserting
  const flagClosed = await initiateExpertClaim(
    caller,
    'rtings',
    { method: 'dns_txt', domain: 'rtings.com' },
    {
      publicClient: expertPublicClient,
      adminClient: adminSuccess,
      flagEnabled: false,
    }
  );
  assert.equal(flagClosed.ok, false);
  assert.equal(flagClosed.status, 503);
  assert.equal(flagClosed.code, 'CLAIM_SCHEMA_PENDING');
  assert.equal(
    insertedPayload,
    null,
    'POST claim must not insert when RATE_EXPERT_CLAIM_ENABLED is off'
  );

  const dnsOk = await initiateExpertClaim(
    caller,
    'rtings',
    { method: 'dns_txt', domain: 'rtings.com' },
    {
      publicClient: expertPublicClient,
      adminClient: adminSuccess,
      flagEnabled: true,
    }
  );
  assert.equal(dnsOk.ok, true);
  assert.equal(dnsOk.status, 200);
  assert.equal(dnsOk.claim?.txtRecordHint, 'rate-expert-verify=rtings');
  assert.equal(
    (insertedPayload as Record<string, unknown> | null)?.claimant_user_id,
    'user-1'
  );
});

test('isExpertClaimEnabled fails closed unless rollout flag AND full column write contract are ready', async () => {
  resetReviewerProfilesTestOverrides();

  // Fails closed when rollout flag is off, even if table returns 200
  const seenSelectCols: string[] = [];
  const readyClient = {
    from(table: string) {
      assert.equal(table, 'expert_claim_requests');
      return {
        select(cols: string) {
          seenSelectCols.push(cols);
          return {
            async limit() {
              return { data: [], error: null };
            },
          };
        },
      };
    },
  };
  assert.equal(
    await isExpertClaimEnabled({ client: readyClient, flagEnabled: false }),
    false,
    'Must fail closed when RATE_EXPERT_CLAIM_ENABLED is not enabled'
  );
  assert.equal(
    seenSelectCols.length,
    0,
    'Must not probe DB when capability flag is off'
  );

  assert.equal(
    await isExpertClaimEnabled({ client: null, flagEnabled: true }),
    false
  );

  const missingTableClient = {
    from(table: string) {
      assert.equal(table, 'expert_claim_requests');
      return {
        select() {
          return {
            async limit() {
              return {
                data: null,
                error: { code: 'PGRST205', message: 'table not found' },
              };
            },
          };
        },
      };
    },
  };
  assert.equal(
    await isExpertClaimEnabled({
      client: missingTableClient,
      flagEnabled: true,
    }),
    false
  );

  // Partial rollout missing required insert columns (42703) must fail closed
  const partialColumnsClient = {
    from(table: string) {
      assert.equal(table, 'expert_claim_requests');
      return {
        select(cols: string) {
          assert.ok(
            cols.includes('claimant_user_id') &&
              cols.includes('verification_target'),
            'Probe must verify full write-contract columns, not only id'
          );
          return {
            async limit() {
              return {
                data: null,
                error: {
                  code: '42703',
                  message: 'column claimant_user_id does not exist',
                },
              };
            },
          };
        },
      };
    },
  };
  assert.equal(
    await isExpertClaimEnabled({
      client: partialColumnsClient,
      flagEnabled: true,
    }),
    false
  );

  const throwingClient = {
    from() {
      throw new Error('network down');
    },
  };
  assert.equal(
    await isExpertClaimEnabled({ client: throwingClient, flagEnabled: true }),
    false
  );

  assert.equal(
    await isExpertClaimEnabled({ client: readyClient, flagEnabled: true }),
    true
  );
  assert.ok(
    seenSelectCols[0]?.includes('claimant_user_id') &&
      seenSelectCols[0]?.includes('profile_slug') &&
      seenSelectCols[0]?.includes('verification_target'),
    'Enabled probe must check full write-contract column list'
  );

  // Undefined query response must fail closed (false), never fail open
  const undefinedResultClient = {
    from() {
      return {
        select() {
          return {
            async limit() {
              return undefined;
            },
          };
        },
      };
    },
  };
  assert.equal(
    await isExpertClaimEnabled({
      client: undefinedResultClient,
      flagEnabled: true,
    }),
    false
  );

  // Explicit { client: null } must NOT be overridden by claimEnabled test override
  setReviewerProfilesTestOverrides({ claimEnabled: true });
  assert.equal(await isExpertClaimEnabled(), true);
  assert.equal(
    await isExpertClaimEnabled({ client: null, flagEnabled: true }),
    false
  );
  resetReviewerProfilesTestOverrides();
});

test('isExpertClaimEnabled uses a GET probe on real @supabase/supabase-js so missing-table 404 PGRST205 fails closed', async () => {
  resetReviewerProfilesTestOverrides();

  const seenMethods: string[] = [];
  const seenUrls: string[] = [];
  const missingTableSupabase = createClient(
    'https://stub.supabase.test',
    'service-role-test-key',
    {
      global: {
        fetch: (async (input, init) => {
          seenMethods.push((init?.method ?? 'GET').toUpperCase());
          seenUrls.push(String(input));
          return new Response(
            JSON.stringify({
              code: 'PGRST205',
              message:
                "Could not find the table 'rate.expert_claim_requests' in the schema cache",
            }),
            {
              status: 404,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }) as typeof globalThis.fetch,
      },
    }
  ).schema('rate');

  assert.equal(
    await isExpertClaimEnabled({
      client: missingTableSupabase,
      flagEnabled: true,
    }),
    false
  );
  assert.deepEqual(
    seenMethods,
    ['GET'],
    'Probe must use GET (not HEAD) so PostgREST 404 PGRST205 is never masked as 204'
  );
  assert.ok(
    seenUrls[0]?.includes('claimant_user_id'),
    'GET probe URL must select full write-contract columns'
  );

  // Unexpected 204 with empty body (data: null, error: null) must also fail closed
  const empty204Supabase = createClient(
    'https://stub.supabase.test',
    'service-role-test-key',
    {
      global: {
        fetch: (async () =>
          new Response(null, { status: 204 })) as typeof globalThis.fetch,
      },
    }
  ).schema('rate');
  assert.equal(
    await isExpertClaimEnabled({
      client: empty204Supabase,
      flagEnabled: true,
    }),
    false
  );

  // Provisioned table returning HTTP 200 JSON array enables claim form when flag is on
  const readySupabase = createClient(
    'https://stub.supabase.test',
    'service-role-test-key',
    {
      global: {
        fetch: (async () =>
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof globalThis.fetch,
      },
    }
  ).schema('rate');
  assert.equal(
    await isExpertClaimEnabled({ client: readySupabase, flagEnabled: true }),
    true
  );
});

test('getExpertClaimAvailabilityResult distinguishes transient outages from disabled flags/missing schema and never poisons cache (DOS/Rate#4923)', async () => {
  resetReviewerProfilesTestOverrides();
  resetPlacePhotosTestOverrides();

  const makeProbeSupabase = (responder: () => Promise<Response>) =>
    createClient('https://stub.supabase.test', 'service-role-test-key', {
      global: {
        fetch: (async () => responder()) as typeof globalThis.fetch,
      },
    }).schema('rate');

  // Disabled flag and missing admin client -> non-degraded false
  assert.deepEqual(
    await getExpertClaimAvailabilityResult({
      client: makeProbeSupabase(
        async () => new Response('boom', { status: 500 })
      ),
      flagEnabled: false,
    }),
    { enabled: false, degraded: false }
  );
  assert.deepEqual(
    await getExpertClaimAvailabilityResult({
      client: null,
      flagEnabled: true,
    }),
    { enabled: false, degraded: false }
  );

  // Missing table / partial rollout / revoked credentials -> non-degraded false
  for (const code of ['PGRST205', '42P01', '42703', 'PGRST204', '42501']) {
    const client = makeProbeSupabase(
      async () =>
        new Response(JSON.stringify({ code, message: `non-outage ${code}` }), {
          status: code === '42501' ? 403 : 404,
          headers: { 'content-type': 'application/json' },
        })
    );
    assert.deepEqual(
      await getExpertClaimAvailabilityResult({ client, flagEnabled: true }),
      { enabled: false, degraded: false },
      `${code} must return non-degraded false`
    );
  }

  // Revoked/rotated admin key & code-less HTTP 401/403/404 responses on real @supabase/supabase-js
  // (HTTP status lives on top-level res.status, not res.error.status) -> non-degraded false
  const authAndMissingHttpCases: Array<[string, () => Promise<Response>]> = [
    [
      '401-invalid-api-key',
      async () =>
        new Response(
          JSON.stringify({
            message: 'Invalid API key',
            hint: 'Double check your Supabase key',
          }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        ),
    ],
    [
      '401-PGRST301',
      async () =>
        new Response(
          JSON.stringify({
            code: 'PGRST301',
            message: 'JWT expired',
          }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        ),
    ],
    [
      '403-codeless',
      async () =>
        new Response(JSON.stringify({ message: 'Forbidden' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    ],
    [
      '404-codeless',
      async () =>
        new Response(JSON.stringify({ message: 'Not Found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    ],
  ];
  for (const [label, responder] of authAndMissingHttpCases) {
    const client = makeProbeSupabase(responder);
    assert.deepEqual(
      await getExpertClaimAvailabilityResult({ client, flagEnabled: true }),
      { enabled: false, degraded: false },
      `${label} must return non-degraded false`
    );
  }

  // Transient DB outages -> degraded true, legacy boolean stays false
  const transientCases: Array<[string, () => Promise<Response>]> = [
    [
      '57014',
      async () =>
        new Response(
          JSON.stringify({
            code: '57014',
            message: 'canceling statement due to statement timeout',
          }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        ),
    ],
    [
      'PGRST002',
      async () =>
        new Response(
          JSON.stringify({
            code: 'PGRST002',
            message:
              'Could not query the database for the schema cache. Retrying.',
          }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        ),
    ],
    ['http502', async () => new Response('Bad Gateway', { status: 502 })],
    [
      'network',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
  ];
  for (const [label, responder] of transientCases) {
    const client = makeProbeSupabase(responder);
    assert.deepEqual(
      await getExpertClaimAvailabilityResult({ client, flagEnabled: true }),
      { enabled: false, degraded: true },
      `${label} must report degraded: true`
    );
    assert.equal(
      await isExpertClaimEnabled({ client, flagEnabled: true }),
      false
    );
  }

  // Explicit HTTP 503 status error object also reports degraded: true
  assert.deepEqual(
    await getExpertClaimAvailabilityResult({
      client: {
        from() {
          return {
            select() {
              return {
                async limit() {
                  return {
                    data: null,
                    error: { status: 503, message: 'Service Unavailable' },
                  };
                },
              };
            },
          };
        },
      },
      flagEnabled: true,
    }),
    { enabled: false, degraded: true }
  );

  // Cache non-poisoning on default cache path (both runtime URL and CI placeholder URL)
  const savedFlag = process.env.RATE_EXPERT_CLAIM_ENABLED;
  try {
    for (const testUrl of [
      'https://stub-claim-cache.supabase.test',
      'https://example.supabase.co',
    ]) {
      resetPlacePhotosTestOverrides();
      resetReviewerProfilesTestOverrides();
      process.env.RATE_EXPERT_CLAIM_ENABLED = '1';

      let callCount = 0;
      let failFirst = true;
      const stubAdminClient = createClient(testUrl, 'service-role-test-key', {
        global: {
          fetch: (async () => {
            callCount += 1;
            if (failFirst) {
              return new Response(
                JSON.stringify({
                  code: 'PGRST002',
                  message:
                    'Could not query the database for the schema cache. Retrying.',
                }),
                { status: 500, headers: { 'content-type': 'application/json' } }
              );
            }
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }) as typeof globalThis.fetch,
        },
      });
      setPlacePhotosTestOverrides({
        adminClient: stubAdminClient as never,
      });

      // Transient outage via legacy boolean must not poison cache
      assert.equal(await isExpertClaimEnabled(), false);
      assert.equal(callCount, 1);

      // Transient outage via result companion returns degraded: true without caching
      assert.deepEqual(await getExpertClaimAvailabilityResult(), {
        enabled: false,
        degraded: true,
      });
      assert.equal(callCount, 2);

      // Recovery hits DB immediately and caches healthy enabled: true
      failFirst = false;
      assert.deepEqual(await getExpertClaimAvailabilityResult(), {
        enabled: true,
        degraded: false,
      });
      assert.equal(callCount, 3);

      // Subsequent call hits cache without extra fetch
      assert.deepEqual(await getExpertClaimAvailabilityResult(), {
        enabled: true,
        degraded: false,
      });
      assert.equal(callCount, 3);
    }
  } finally {
    if (savedFlag === undefined) {
      delete process.env.RATE_EXPERT_CLAIM_ENABLED;
    } else {
      process.env.RATE_EXPERT_CLAIM_ENABLED = savedFlag;
    }
    resetPlacePhotosTestOverrides();
    resetReviewerProfilesTestOverrides();
  }
});

test('getPublicReviewerProfile loads live achievement_definitions columns (title_en, title_vi, xp_reward)', async () => {
  const mockClient = {
    from(table: string) {
      if (table === 'reviewer_profiles') {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      async limit() {
                        return {
                          data: [
                            {
                              id: 'prof-ach-1',
                              slug: 'lan-anh',
                              display_name: 'Lan Anh',
                              avatar_url: null,
                              bio: 'Audio reviewer',
                              profile_kind: 'rate_member',
                              identity_level: 1,
                              expert_source_id: null,
                              trust_xp: 600,
                              level: 6,
                              rank_tier: 'silver',
                              created_at: '2026-10-01T00:00:00Z',
                            },
                          ],
                          error: null,
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'profile_achievements') {
        return {
          select() {
            return {
              eq() {
                return {
                  async limit() {
                    return {
                      data: [
                        {
                          achievement_code: 'first_verified_review',
                          unlocked_at: '2026-11-01T12:00:00Z',
                        },
                      ],
                      error: null,
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'achievement_definitions') {
        return {
          select(cols: string) {
            assert.ok(cols.includes('title_en'));
            assert.ok(cols.includes('xp_reward'));
            assert.equal(cols.includes('xp_bonus'), false);
            return {
              eq() {
                return {
                  async limit() {
                    return {
                      data: [
                        {
                          code: 'first_verified_review',
                          title_en: 'First Verified Review',
                          title_vi: 'Đánh giá xác thực đầu tiên',
                          icon: 'shield-check',
                          xp_reward: 100,
                        },
                      ],
                      error: null,
                    };
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            eq() {
              return {
                async limit() {
                  return { data: [], error: null };
                },
              };
            },
          };
        },
      };
    },
  };

  const profile = await getPublicReviewerProfile('lan-anh', {
    client: mockClient,
  });
  assert.ok(profile);
  assert.equal(profile.achievements.length, 1);
  assert.equal(profile.achievements[0]?.code, 'first_verified_review');
  assert.equal(profile.achievements[0]?.title, 'First Verified Review');
  assert.equal(profile.achievements[0]?.icon, 'shield-check');
  assert.equal(profile.achievements[0]?.xpBonus, 100);
  assert.equal(profile.achievements[0]?.unlocked, true);
});

test('getPublicReviewerProfile filters expert_citations by status=published and preserves exact totalCount', async () => {
  const expertSourceFilters: Array<[string, unknown]> = [];
  const citationFilters: Array<[string, unknown]> = [];

  const mockClient = {
    from(table: string) {
      if (table === 'reviewer_profiles') {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      async limit() {
                        return { data: [], error: null };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'expert_sources') {
        return {
          select() {
            return {
              eq(col1: string, val1: unknown) {
                expertSourceFilters.push([col1, val1]);
                return {
                  eq(col2: string, val2: unknown) {
                    expertSourceFilters.push([col2, val2]);
                    return {
                      async limit() {
                        return {
                          data: [
                            {
                              id: 'src-notebookcheck',
                              slug: 'notebookcheck',
                              name: 'Notebookcheck',
                              domain: 'notebookcheck.net',
                              source_kind: 'lab_benchmark',
                              is_active: true,
                            },
                          ],
                          error: null,
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'expert_citations') {
        return {
          select(cols: string, opts?: { count?: string }) {
            assert.equal(opts?.count, 'exact');
            assert.equal(cols.includes('category_slug'), false);
            assert.ok(
              cols.includes('master_products(name, slug, category_id)')
            );
            assert.ok(cols.includes('items(name, slug, category_id)'));
            return {
              eq(col1: string, val1: unknown) {
                citationFilters.push([col1, val1]);
                return {
                  eq(col2: string, val2: unknown) {
                    citationFilters.push([col2, val2]);
                    return {
                      order() {
                        return {
                          async limit() {
                            const statusEntry = citationFilters.find(
                              ([col]) => col === 'status'
                            );
                            if (statusEntry?.[1] !== 'published') {
                              return { data: [], error: null, count: 0 };
                            }
                            return {
                              data: [
                                {
                                  id: 'cit-nb-1',
                                  source_url:
                                    'https://www.notebookcheck.net/review-1.html',
                                  normalized_score_5: 4.5,
                                  tested_variant_note: '16GB / 512GB',
                                  published_at: '2026-12-01T00:00:00Z',
                                  master_products: {
                                    name: 'ThinkPad X1 Carbon Gen 13',
                                    slug: 'thinkpad-x1-carbon-gen-13',
                                    category_id: 'cat-laptops',
                                  },
                                  items: null,
                                },
                                {
                                  id: 'cit-place-2',
                                  source_url:
                                    'https://rate.vn/places/highlands-coffee',
                                  normalized_score_5: 4.2,
                                  tested_variant_note: null,
                                  published_at: '2026-12-02T00:00:00Z',
                                  master_products: null,
                                  items: {
                                    name: 'Highlands Coffee Nguyen Hue',
                                    slug: 'highlands-coffee-nguyen-hue',
                                    category_id: 'cat-cafes',
                                  },
                                },
                              ],
                              error: null,
                              count: 27,
                            };
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            eq() {
              return {
                async limit() {
                  return { data: [], error: null };
                },
              };
            },
          };
        },
      };
    },
  };

  const profile = await getPublicReviewerProfile('notebookcheck', {
    client: mockClient,
    categorySlugMap: new Map([
      ['cat-laptops', 'laptops'],
      ['cat-cafes', 'cafes'],
    ]),
  });
  assert.ok(profile);
  assert.deepEqual(expertSourceFilters, [
    ['slug', 'notebookcheck'],
    ['is_active', true],
  ]);
  assert.deepEqual(citationFilters, [
    ['source_id', 'src-notebookcheck'],
    ['status', 'published'],
  ]);
  assert.equal(
    citationFilters.some(([col, val]) => col === 'status' && val === 'active'),
    false
  );
  assert.equal(profile.expertSource?.citationCount, 27);
  assert.equal(profile.recentExpertScores.length, 2);
  assert.equal(
    profile.recentExpertScores[0]?.targetHref,
    '/laptops/thinkpad-x1-carbon-gen-13'
  );
  assert.equal(
    profile.recentExpertScores[1]?.targetTitle,
    'Highlands Coffee Nguyen Hue'
  );
  assert.equal(
    profile.recentExpertScores[1]?.targetHref,
    '/cafes/highlands-coffee-nguyen-hue'
  );
});

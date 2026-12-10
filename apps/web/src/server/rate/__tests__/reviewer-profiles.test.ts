import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REVIEWER_PROFILE_PUBLIC_SELECT,
  computeRankProgress,
  getPublicReviewerProfile,
  identityLevelKey,
  initiateExpertClaim,
  isMissingReviewerSchemaError,
  isValidReviewerSlug,
  resolveReviewWeight,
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
        select() {
          return {
            eq() {
              return {
                eq() {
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
  assert.equal(profile.recentExpertScores.length, 1);
  assert.equal(profile.recentExpertScores[0]?.score10, 8.8);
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

  const callerMissingTable = {
    userId: 'user-1',
    rateClient: {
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
    } as never,
  };

  const badMethod = await initiateExpertClaim(
    callerMissingTable,
    'rtings',
    { method: 'invalid' },
    { publicClient: expertPublicClient }
  );
  assert.equal(badMethod.status, 400);

  const mismatchDomain = await initiateExpertClaim(
    callerMissingTable,
    'rtings',
    { method: 'email_domain', contactEmail: 'editor@other.com' },
    { publicClient: expertPublicClient }
  );
  assert.equal(mismatchDomain.status, 400);
  assert.equal(mismatchDomain.code, 'DOMAIN_MISMATCH');

  const pendingSchema = await initiateExpertClaim(
    callerMissingTable,
    'rtings',
    { method: 'email_domain', contactEmail: 'editor@rtings.com' },
    { publicClient: expertPublicClient }
  );
  assert.equal(pendingSchema.ok, false);
  assert.equal(pendingSchema.status, 503);
  assert.equal(pendingSchema.code, 'CLAIM_SCHEMA_PENDING');

  const callerSuccess = {
    userId: 'user-1',
    rateClient: {
      from() {
        return {
          insert() {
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
    } as never,
  };

  const dnsOk = await initiateExpertClaim(
    callerSuccess,
    'rtings',
    { method: 'dns_txt', domain: 'rtings.com' },
    { publicClient: expertPublicClient }
  );
  assert.equal(dnsOk.ok, true);
  assert.equal(dnsOk.status, 200);
  assert.equal(dnsOk.claim?.txtRecordHint, 'rate-expert-verify=rtings');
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

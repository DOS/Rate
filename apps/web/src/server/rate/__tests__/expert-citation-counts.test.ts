import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MasterProduct } from '@repo/shared-data';

import { attachMasterProductsExpertScoreOrigins } from '../../../lib/rate-api';
import { getPublishedExpertCitationCountsBatch } from '../expert-citation-counts';

const ITEM_ID = '11111111-1111-4111-8111-111111114649';
const MASTER_256 = '22222222-2222-4222-8222-222222224641';
const MASTER_512 = '22222222-2222-4222-8222-222222224642';
const MASTER_ZERO = '22222222-2222-4222-8222-222222224643';
const MASTER_AUTO = '22222222-2222-4222-8222-222222224644';

describe('getPublishedExpertCitationCountsBatch & live origin pooling (DOS/Rate#4649)', () => {
  it('pools multi-variant citations under itemMasterGroups, deduplicates by (source_id, source_url), and excludes automated benchmarks', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const prevFetch = globalThis.fetch;

    const capturedUrls: string[] = [];
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://unit-test.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'unit-test-anon-key';

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const rawUrl = typeof input === 'string' ? input : input.toString();
      capturedUrls.push(rawUrl);
      const parsed = new URL(rawUrl);
      if (!parsed.pathname.endsWith('/rest/v1/expert_citations')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      const query = parsed.search;
      if (query.includes('item_id=in.')) {
        return new Response(
          JSON.stringify([
            {
              id: 'cit-1',
              item_id: ITEM_ID,
              master_product_id: MASTER_256,
              source_id: 'src-rtings',
              source_url:
                'https://www.rtings.com/laptop/reviews/apple/macbook-neo',
              status: 'published',
              expert_sources: {
                domain: 'rtings.com',
                source_kind: 'lab_benchmark',
                is_active: true,
              },
            },
          ]),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        );
      }

      return new Response(
        JSON.stringify([
          {
            id: 'cit-2',
            item_id: ITEM_ID,
            master_product_id: MASTER_512,
            source_id: 'src-rtings',
            source_url:
              'https://www.rtings.com/laptop/reviews/apple/macbook-neo',
            status: 'published',
            expert_sources: {
              domain: 'rtings.com',
              source_kind: 'lab_benchmark',
              is_active: true,
            },
          },
          {
            id: 'cit-3',
            item_id: null,
            master_product_id: MASTER_512,
            source_id: 'src-notebookcheck',
            source_url:
              'https://www.notebookcheck.net/Apple-MacBook-Neo-Review.html',
            status: 'published',
            expert_sources: {
              domain: 'notebookcheck.net',
              source_kind: 'editorial_publication',
              is_active: true,
            },
          },
          {
            id: 'cit-auto',
            item_id: null,
            master_product_id: MASTER_AUTO,
            source_id: 'src-rate-auto',
            source_url: 'https://rate.vn/methodology#automated-benchmark',
            status: 'published',
            expert_sources: {
              domain: 'rate.vn',
              source_kind: 'public_telemetry',
              is_active: true,
            },
          },
        ]),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    }) as typeof fetch;

    try {
      const result = await getPublishedExpertCitationCountsBatch({
        masterProductIds: [MASTER_ZERO, MASTER_AUTO],
        itemMasterGroups: {
          [ITEM_ID]: [MASTER_256, MASTER_512],
        },
      });

      assert.ok(
        capturedUrls.some(
          (u) =>
            u.includes('/rest/v1/expert_citations') &&
            u.includes('status=eq.published')
        ),
        'must filter rate.expert_citations by status=published'
      );
      assert.equal(
        result.byItemId[ITEM_ID],
        2,
        'Item count must pool both variants and deduplicate shared (source_id, source_url) -> 2'
      );
      assert.equal(
        result.byMasterProductId[MASTER_512],
        2,
        '512GB variant has 2 distinct published citations'
      );
      assert.equal(
        result.byMasterProductId[MASTER_ZERO],
        undefined,
        'product with 0 published citations must be omitted from result map'
      );
      assert.equal(
        result.byMasterProductId[MASTER_AUTO],
        undefined,
        'automated-benchmark-only product must be omitted from expert review count map'
      );

      const enriched = await attachMasterProductsExpertScoreOrigins([
        {
          id: MASTER_256,
          item_id: ITEM_ID,
          slug: 'macbook-neo-256gb',
          name: 'MacBook Neo 256GB',
          brand: 'Apple',
          expert_rating: 4.3,
        } as unknown as MasterProduct,
        {
          id: MASTER_512,
          item_id: ITEM_ID,
          slug: 'macbook-neo-512gb',
          name: 'MacBook Neo 512GB',
          brand: 'Apple',
          expert_rating: 4.3,
        } as unknown as MasterProduct,
        {
          id: MASTER_AUTO,
          slug: 'auto-bench-laptop',
          name: 'Auto Bench Laptop',
          brand: 'Test',
          expert_rating: 4.1,
        } as unknown as MasterProduct,
      ]);

      assert.equal(enriched[0]!.expert_score_origin, 'external_expert');
      assert.equal(enriched[0]!.expert_review_count, 2);
      assert.equal(enriched[1]!.expert_score_origin, 'external_expert');
      assert.equal(enriched[1]!.expert_review_count, 2);
      assert.equal(enriched[2]!.expert_score_origin, 'automated_benchmark');
      assert.equal(enriched[2]!.expert_review_count, undefined);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevAnon === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    }
  });
});

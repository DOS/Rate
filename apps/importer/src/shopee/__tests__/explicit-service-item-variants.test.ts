/**
 * Explicit service Item/Variant keys suite (DOS/Rate#2057):
 * - Normalizer preserves explicit `model_key`, `item_key`, `variant_key`, `variant_name`,
 *   `sort_order`, and `item_name` for service/sizeless categories.
 * - Invalid `explicitModelKey` (underscore, >41 chars, malformed) is rejected fail-closed by
 *   schema/pipeline validation and safely ignored by direct normalizer calls.
 * - Storage device categories (`smartphones`, etc.) are never altered by explicit overrides.
 * - EntityMatcher consolidates variants under one `rate.items` row by exact `item_key`,
 *   persists `variant_name` + `sort_order` on insert/update, preserves per-plan `custom_fields`,
 *   and cleanly sets `name` + non-colliding `slug` on newly seeded Items.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isExplicitServiceModelKey, splitModelKey } from '@repo/shared-data';
import { EXPLICIT_SERVICE_CATEGORY_SLUGS, ProductNormalizer } from '../product-normalizer.js';
import { EntityMatcher } from '../entity-matcher.js';
import { ShopeeIngestionPipeline } from '../shopee-to-supabase.js';
import { AiSpecEnricher } from '../ai-spec-enricher.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null };

interface DbCall {
  table: string;
  op: 'select' | 'upsert' | 'insert' | 'update' | 'rpc';
  cols?: string;
  payload?: Row;
  filters: Array<[string, unknown]>;
}

const normalizer = new ProductNormalizer();

const passthroughEnricher = {
  enrichCandidate: async <T>(candidate: T) => candidate,
  getProviderInfo: () => ({ provider: 'mock', model: 'mock', configured: false }),
} as unknown as AiSpecEnricher;

function makeServiceListing(overrides: Partial<ShopeeProduct> & { title: string }): ShopeeProduct {
  return {
    platform: 'hostvn',
    entityType: 'service',
    categorySlug: 'vps-hosting',
    itemId: 'svc-1',
    shopId: 'hostvn-official',
    url: 'https://hostvn.net/cloud-vps',
    brand: 'HOSTVN',
    priceMin: 1_200_000,
    priceMax: 1_200_000,
    currency: 'VND',
    historicalSold: 0,
    ratingStar: 0,
    ratingCount: 0,
    images: [],
    models: [],
    attributes: [],
    shop: {
      shopId: 'hostvn-official',
      name: 'HOSTVN',
      isMall: true,
    },
    reviews: [],
    pricesOnly: true,
    ...overrides,
  };
}

function createMockDb(handler: (call: DbCall) => Result | undefined) {
  const calls: DbCall[] = [];
  const run = (call: DbCall): Result => handler(call) ?? { data: null, error: null };
  const builder = (call: DbCall) => {
    const b: Record<string, unknown> = {};
    for (const name of ['neq', 'gt', 'gte', 'lte', 'lt', 'in', 'order', 'limit', 'is']) {
      b[name] = () => b;
    }
    b.eq = (col: string, val: unknown) => {
      call.filters.push([col, val]);
      return b;
    };
    b.select = (cols: string) => {
      if (call.op === 'select') call.cols = cols;
      return b;
    };
    b.maybeSingle = () => Promise.resolve(run(call));
    b.single = () => Promise.resolve(run(call));
    b.then = (resolve: (r: Result) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(run(call)).then(resolve, reject);
    return b;
  };
  const client = {
    from(table: string) {
      const start = (op: DbCall['op'], extra: Partial<DbCall> = {}) => {
        const call: DbCall = { table, op, filters: [], ...extra };
        calls.push(call);
        return builder(call);
      };
      return {
        select: (cols: string) => start('select', { cols }),
        upsert: (payload: Row) => start('upsert', { payload }),
        insert: (payload: Row) => start('insert', { payload }),
        update: (payload: Row) => start('update', { payload }),
      };
    },
    rpc(fn: string, args: Row) {
      const call: DbCall = { table: fn, op: 'rpc', payload: args, filters: [] };
      calls.push(call);
      return Promise.resolve(run(call));
    },
  } as unknown as RateSupabaseClient;
  return { client, calls };
}

const eqFilter = (call: DbCall, col: string) => call.filters.find(([c]) => c === col)?.[1];

describe('Explicit service Item/Variant keys (DOS/Rate#2057)', () => {
  it('groups HOSTVN Cloud 16GB and Cloud 2GB under the same item_key with distinct variants and sort_order', () => {
    const cloud16 = normalizer.normalize(
      makeServiceListing({
        title: 'HOSTVN CLOUD 16GB',
        itemId: 'hostvn-cloud-16gb',
        explicitModelKey: 'hostvn:vps-hosting:cloud-16gb',
        explicitVariantName: 'Cloud 16GB',
        explicitSortOrder: 70,
        explicitItemName: 'HOSTVN',
      })
    );
    const cloud2 = normalizer.normalize(
      makeServiceListing({
        title: 'HOSTVN CLOUD 2GB',
        itemId: 'hostvn-cloud-2gb',
        priceMin: 180_000,
        priceMax: 180_000,
        explicitModelKey: 'hostvn:vps-hosting:cloud-2gb',
        explicitVariantName: 'Cloud 2GB',
        explicitSortOrder: 20,
        explicitItemName: 'HOSTVN',
      })
    );

    assert.equal(cloud16.item_key, 'hostvn:vps-hosting');
    assert.equal(cloud2.item_key, 'hostvn:vps-hosting');
    assert.equal(cloud16.model_key, 'hostvn:vps-hosting:cloud-16gb');
    assert.equal(cloud2.model_key, 'hostvn:vps-hosting:cloud-2gb');
    assert.equal(cloud16.variant_key, 'cloud-16gb');
    assert.equal(cloud2.variant_key, 'cloud-2gb');
    assert.equal(cloud16.variant_name, 'Cloud 16GB');
    assert.equal(cloud2.variant_name, 'Cloud 2GB');
    assert.equal(cloud16.sort_order, 70);
    assert.equal(cloud2.sort_order, 20);
    assert.equal(cloud16.item_name, 'HOSTVN');
    assert.equal(cloud2.item_name, 'HOSTVN');
    assert.equal(cloud16.item_slug, 'hostvn-vps-hosting');
    assert.equal(cloud2.item_slug, 'hostvn-vps-hosting');
    assert.equal(cloud16.slug, 'hostvn-vps-hosting-cloud-16gb');
    assert.equal(cloud2.slug, 'hostvn-vps-hosting-cloud-2gb');
    assert.equal(cloud16.storage_gb, null);
    assert.equal(cloud2.storage_gb, null);
    assert.equal(cloud16.variant_known, true);
    assert.equal(cloud16.variant_source, 'sku');
    assert.equal(cloud16.keyable, true);
    assert.equal(cloud16.needs_review, false);
  });

  it('preserves explicit keys for bank-savings (ACB) and internet-telecom (FPT Telecom)', () => {
    const acb12 = normalizer.normalize(
      makeServiceListing({
        platform: 'acb',
        categorySlug: 'bank-savings',
        title: 'ACB VND Savings (12 tháng)',
        brand: 'ACB',
        priceMin: 5.2,
        priceMax: 5.2,
        currency: 'PCT',
        url: 'https://acb.com.vn/lai-suat',
        shop: { shopId: 'acb-official', name: 'ACB', isMall: true },
        explicitModelKey: 'acb:vnd-savings:12-thang',
        explicitVariantName: '12 tháng',
        explicitSortOrder: 12,
        explicitItemName: 'ACB Tiết kiệm VND',
      })
    );
    assert.equal(acb12.category_slug, 'bank-savings');
    assert.equal(acb12.item_key, 'acb:vnd-savings');
    assert.equal(acb12.variant_key, '12-thang');
    assert.equal(acb12.model_key, 'acb:vnd-savings:12-thang');
    assert.equal(acb12.variant_name, '12 tháng');
    assert.equal(acb12.sort_order, 12);
    assert.equal(acb12.item_name, 'ACB Tiết kiệm VND');
    assert.equal(acb12.item_slug, 'acb-vnd-savings');
    assert.equal(acb12.slug, 'acb-vnd-savings-12-thang');

    const fptGiga = normalizer.normalize(
      makeServiceListing({
        platform: 'fpttelecom',
        categorySlug: 'internet-telecom',
        title: 'FPT Telecom Giga',
        brand: 'FPT Telecom',
        priceMin: 180_000,
        priceMax: 180_000,
        url: 'https://fpt.vn/internet',
        shop: { shopId: 'fpt-official', name: 'FPT Telecom', isMall: true },
        explicitModelKey: 'fpt-telecom:internet:giga',
        explicitVariantName: 'Giga',
        explicitSortOrder: 10,
        explicitItemName: 'FPT Telecom Internet',
      })
    );
    assert.equal(fptGiga.category_slug, 'internet-telecom');
    assert.equal(fptGiga.item_key, 'fpt-telecom:internet');
    assert.equal(fptGiga.variant_key, 'giga');
    assert.equal(fptGiga.model_key, 'fpt-telecom:internet:giga');
    assert.equal(fptGiga.variant_name, 'Giga');
    assert.equal(fptGiga.sort_order, 10);
    assert.equal(fptGiga.item_name, 'FPT Telecom Internet');
    assert.equal(fptGiga.item_slug, 'fpt-telecom-internet');
    assert.equal(fptGiga.slug, 'fpt-telecom-internet-giga');
  });

  it('safely ignores invalid explicitModelKey in normalizer and rejects it fail-closed in pipeline', async () => {
    const invalidKeys = [
      'hostvn:vps-hosting:cloud_16gb',
      `hostvn:vps-hosting:${'a'.repeat(42)}`,
      'hostvn:vps-hosting',
      'hostvn:vps-hosting:unknown',
      'hostvn:vps-hosting:standard',
      'hostvn:vps-hosting:default',
      ['HOSTVN', 'vps-hosting', 'cloud-16gb'].join(':'),
      ['hostvn', '', 'cloud-16gb'].join(':'),
      ['hostvn', 'vps-hosting', '-cloud'].join(':'),
    ];
    for (const badKey of invalidKeys) {
      assert.equal(isExplicitServiceModelKey(badKey), false, badKey);
      const out = normalizer.normalize(
        makeServiceListing({
          title: 'HOSTVN CLOUD 16GB',
          explicitModelKey: badKey,
          explicitVariantName: 'Cloud 16GB',
          explicitSortOrder: 70,
        })
      );
      assert.notEqual(out.model_key, badKey, badKey);
      assert.equal(out.variant_key, 'unknown', badKey);
      assert.equal(out.variant_name, 'Standard', badKey);
      assert.equal(out.sort_order, undefined, badKey);
      assert.equal(out.explicit_service_key, undefined, badKey);
    }

    // Pipeline rejects invalid explicitModelKey fail-closed before any DB write.
    const db = createMockDb(() => ({ data: null, error: null }));
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: db.client });
    await assert.rejects(
      pipeline.ingestProduct(
        makeServiceListing({
          title: 'HOSTVN CLOUD 16GB',
          explicitModelKey: 'hostvn:vps-hosting:cloud_16gb',
        })
      ),
      /explicitModelKey/i
    );
    await assert.rejects(
      pipeline.ingestProduct(makeServiceListing({ title: 'HOSTVN CLOUD 16GB' }), undefined, {
        explicitModelKey: `hostvn:vps-hosting:${'a'.repeat(42)}`,
      }),
      /explicitModelKey/i
    );
    for (const reserved of ['unknown', 'standard', 'default']) {
      await assert.rejects(
        pipeline.ingestProduct(
          makeServiceListing({
            title: 'HOSTVN CLOUD 16GB',
            explicitModelKey: `hostvn:vps-hosting:${reserved}`,
          })
        ),
        /explicitModelKey/i
      );
    }
    assert.equal(db.calls.length, 0, 'invalid explicit key must fail before any DB call');
  });

  it('restricts explicitModelKey strictly to service categories (ignores smartphones, earbuds, monitors)', () => {
    assert.deepEqual([...EXPLICIT_SERVICE_CATEGORY_SLUGS].sort(), [
      'bank-savings',
      'credit-cards',
      'internet-telecom',
      'vps-hosting',
    ]);

    const phone = normalizer.normalize({
      title: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
      explicitModelKey: 'custom:phone:override',
      explicitVariantName: 'Custom Plan',
      explicitSortOrder: 5,
    } as ShopeeProduct);
    assert.equal(phone.category_slug, 'smartphones');
    assert.equal(phone.model_key, 'apple:iphone-16-pro-max:256gb');
    assert.equal(phone.item_key, 'apple:iphone-16-pro-max');
    assert.equal(phone.variant_key, '256gb');
    assert.equal(phone.variant_name, '256GB');
    assert.equal(phone.sort_order, undefined);
    assert.equal(phone.explicit_service_key, undefined);

    const earbuds = normalizer.normalize({
      categorySlug: 'earbuds',
      title: 'Tai nghe Bluetooth Apple AirPods Pro 2 (USB-C) Chính hãng VN/A',
      explicitModelKey: 'apple:airpods-pro-2:usb-c',
      explicitVariantName: 'USB-C',
      explicitSortOrder: 10,
    } as ShopeeProduct);
    assert.equal(earbuds.category_slug, 'earbuds');
    assert.equal(earbuds.model_key, 'apple:airpods-pro-2:unknown');
    assert.equal(earbuds.variant_key, 'unknown');
    assert.equal(earbuds.variant_name, 'Standard');
    assert.equal(earbuds.sort_order, undefined);
    assert.equal(earbuds.explicit_service_key, undefined);

    const monitor = normalizer.normalize({
      categorySlug: 'monitors',
      title: 'Màn hình Dell UltraSharp U2723QE 27 inch 4K',
      explicitModelKey: 'dell:ultrasharp-u2723qe:27-inch',
      explicitVariantName: '27 inch',
      explicitSortOrder: 10,
    } as ShopeeProduct);
    assert.equal(monitor.category_slug, 'monitors');
    assert.equal(monitor.variant_key, 'unknown');
    assert.equal(monitor.variant_name, 'Standard');
    assert.equal(monitor.sort_order, undefined);
    assert.equal(monitor.explicit_service_key, undefined);
  });

  it('uses explicitItemName directly as canonicalName when explicitVariantName is omitted or already included', () => {
    const withoutVariantName = normalizer.normalize(
      makeServiceListing({
        platform: 'acb',
        categorySlug: 'bank-savings',
        title: 'ACB Lai suat tiet kiem 12T raw title',
        brand: 'ACB',
        explicitModelKey: 'acb:vnd-savings:12-thang',
        explicitItemName: 'ACB Tiết kiệm VND',
      })
    );
    assert.equal(withoutVariantName.name, 'ACB Tiết kiệm VND');
    assert.equal(withoutVariantName.variant_name, '12-thang');

    const includedVariantName = normalizer.normalize(
      makeServiceListing({
        platform: 'fpttelecom',
        categorySlug: 'internet-telecom',
        title: 'FPT Internet raw title',
        brand: 'FPT Telecom',
        explicitModelKey: 'fpt-telecom:internet:giga',
        explicitVariantName: 'Giga',
        explicitItemName: 'FPT Telecom Giga',
      })
    );
    assert.equal(includedVariantName.name, 'FPT Telecom Giga');
  });

  it('EntityMatcher consolidates variants under one rate.items row, persists sort_order/variant_name, and preserves per-plan custom_fields', async () => {
    const itemsTable: Array<{
      id: string;
      item_key: string;
      name: string;
      slug: string;
      status: string;
      specifications: Row;
    }> = [];
    const mastersTable: Array<{
      id: string;
      item_id: string;
      model_key: string;
      variant_key: string;
      variant_name: string | null;
      sort_order: number | null;
      status: string;
      specifications: Row;
    }> = [];
    let nextMasterNum = 1;

    const db = createMockDb(call => {
      if (call.table === 'items' && call.op === 'select') {
        const byKey = eqFilter(call, 'item_key');
        const byId = eqFilter(call, 'id');
        const found = itemsTable.find(i =>
          byId !== undefined ? i.id === byId : i.item_key === byKey
        );
        return { data: found ?? null, error: null };
      }
      if (call.table === 'items' && call.op === 'update') {
        const id = eqFilter(call, 'id');
        const found = itemsTable.find(i => i.id === id);
        if (found && call.payload) {
          if (typeof call.payload.name === 'string') found.name = call.payload.name;
          if (typeof call.payload.slug === 'string') found.slug = call.payload.slug;
        }
        return { data: found ? [found] : [], error: null };
      }
      if (call.table === 'master_products' && call.op === 'select') {
        const itemId = eqFilter(call, 'item_id');
        if (itemId !== undefined) {
          return {
            data: mastersTable.filter(m => m.item_id === itemId),
            error: null,
          };
        }
        const id = eqFilter(call, 'id');
        if (id !== undefined && call.cols === 'item_id') {
          const found = mastersTable.find(m => m.id === id);
          return { data: found ? { item_id: found.item_id } : null, error: null };
        }
        return { data: null, error: null };
      }
      if (call.table === 'master_products' && call.op === 'upsert') {
        const payload = call.payload ?? {};
        const modelKey = String(payload.model_key ?? '');
        const parts = splitModelKey(modelKey);
        assert.ok(parts, `expected valid model_key, got ${modelKey}`);
        let item = itemsTable.find(i => i.item_key === parts.itemKey);
        if (!item) {
          item = {
            id: `item-${itemsTable.length + 1}`,
            item_key: parts.itemKey,
            // Simulate M1 trigger setting raw master name & slug before EntityMatcher syncs them.
            name: String(payload.name ?? ''),
            slug: String(payload.slug ?? ''),
            status: 'published',
            specifications: {
              category_slug: 'vps-hosting',
              availability: { status: 'Available' },
              custom_fields: { vcpu: 8, ram_gb: 16, dedicated_ip: true },
            },
          };
          itemsTable.push(item);
        }
        const created = {
          id: `master-${nextMasterNum++}`,
          item_id: item.id,
          model_key: modelKey,
          variant_key: parts.variantKey,
          variant_name: typeof payload.variant_name === 'string' ? payload.variant_name : null,
          sort_order: typeof payload.sort_order === 'number' ? payload.sort_order : null,
          status: String(payload.status ?? 'draft'),
          specifications: (payload.specifications as Row) ?? {},
        };
        mastersTable.push(created);
        return { data: [{ id: created.id }], error: null };
      }
      if (call.table === 'master_products' && call.op === 'update') {
        const id = eqFilter(call, 'id');
        const found = mastersTable.find(m => m.id === id);
        if (found && call.payload) {
          if (typeof call.payload.variant_name === 'string') {
            found.variant_name = call.payload.variant_name;
          }
          if (typeof call.payload.sort_order === 'number') {
            found.sort_order = call.payload.sort_order;
          }
        }
        return { data: found ? [found] : [], error: null };
      }
      return { data: null, error: null };
    });

    const matcher = new EntityMatcher(db.client, passthroughEnricher, { itemModel: 'item' });

    // 1. First plan seeds the consolidated Item and updates its name & slug cleanly.
    const c16 = normalizer.normalize(
      makeServiceListing({
        title: 'HOSTVN CLOUD 16GB',
        explicitModelKey: 'hostvn:vps-hosting:cloud-16gb',
        explicitVariantName: 'Cloud 16GB',
        explicitSortOrder: 70,
        explicitItemName: 'HOSTVN',
        metadata: { custom_fields: { vcpu: 8, ram_gb: 16 } },
      })
    );
    const r16 = await matcher.resolveItemAndVariant(c16, 'cat-vps', 'HOSTVN CLOUD 16GB');
    assert.equal(r16.isNew, true);
    assert.equal(r16.itemId, 'item-1');
    assert.equal(r16.variantSource, 'sku');
    assert.equal(itemsTable.length, 1);
    assert.equal(itemsTable[0]!.item_key, 'hostvn:vps-hosting');
    assert.equal(itemsTable[0]!.name, 'HOSTVN');
    assert.equal(itemsTable[0]!.slug, 'hostvn-vps-hosting');
    assert.equal(mastersTable[0]!.variant_name, 'Cloud 16GB');
    assert.equal(mastersTable[0]!.sort_order, 70);
    assert.equal(
      db.calls.some(c => c.table === 'match_item'),
      false,
      'explicit service key must skip fuzzy match_item RPC'
    );

    // 2. Second plan matches the SAME consolidated Item and keeps its own custom_fields.
    const c2 = normalizer.normalize(
      makeServiceListing({
        title: 'HOSTVN CLOUD 2GB',
        explicitModelKey: 'hostvn:vps-hosting:cloud-2gb',
        explicitVariantName: 'Cloud 2GB',
        explicitSortOrder: 20,
        explicitItemName: 'HOSTVN',
        metadata: { custom_fields: { vcpu: 1, ram_gb: 2 } },
      })
    );
    const r2 = await matcher.resolveItemAndVariant(c2, 'cat-vps', 'HOSTVN CLOUD 2GB');
    assert.equal(r2.isNew, true);
    assert.equal(r2.itemId, 'item-1', 'must reuse the same consolidated Item');
    assert.equal(itemsTable.length, 1, 'must not create a second per-plan Item');
    assert.equal(mastersTable.length, 2);
    assert.equal(mastersTable[1]!.variant_key, 'cloud-2gb');
    assert.equal(mastersTable[1]!.variant_name, 'Cloud 2GB');
    assert.equal(mastersTable[1]!.sort_order, 20);
    assert.deepEqual(
      mastersTable[1]!.specifications.custom_fields,
      { vcpu: 1, ram_gb: 2 },
      'sibling-only custom_fields (dedicated_ip) on parent Item must not leak onto plan B'
    );

    // 2b. A third plan with no custom_fields inherits no sibling custom_fields either.
    const cBasic = normalizer.normalize(
      makeServiceListing({
        title: 'HOSTVN CLOUD BASIC',
        explicitModelKey: 'hostvn:vps-hosting:cloud-basic',
        explicitVariantName: 'Cloud Basic',
        explicitSortOrder: 10,
        explicitItemName: 'HOSTVN',
      })
    );
    const rBasic = await matcher.resolveItemAndVariant(cBasic, 'cat-vps', 'HOSTVN CLOUD BASIC');
    assert.equal(rBasic.isNew, true);
    assert.equal(rBasic.itemId, 'item-1');
    assert.equal(
      mastersTable[2]!.specifications.custom_fields,
      undefined,
      'plan with no custom_fields must not inherit parent Item custom_fields'
    );

    // 3. Re-matching an existing variant updates changed variant_name/sort_order cleanly.
    const c2Updated = normalizer.normalize(
      makeServiceListing({
        title: 'HOSTVN CLOUD 2GB',
        explicitModelKey: 'hostvn:vps-hosting:cloud-2gb',
        explicitVariantName: 'Cloud 2GB NVMe',
        explicitSortOrder: 25,
        explicitItemName: 'HOSTVN',
      })
    );
    const r2Updated = await matcher.resolveItemAndVariant(c2Updated, 'cat-vps', 'HOSTVN CLOUD 2GB');
    assert.equal(r2Updated.isNew, false);
    assert.equal(r2Updated.masterId, mastersTable[1]!.id);
    assert.equal(mastersTable[1]!.variant_name, 'Cloud 2GB NVMe');
    assert.equal(mastersTable[1]!.sort_order, 25);

    // 4. Re-matching with identical variant_name/sort_order sends no redundant master UPDATE.
    const updatesBefore = db.calls.filter(
      c => c.table === 'master_products' && c.op === 'update'
    ).length;
    await matcher.resolveItemAndVariant(c2Updated, 'cat-vps', 'HOSTVN CLOUD 2GB');
    const updatesAfter = db.calls.filter(
      c => c.table === 'master_products' && c.op === 'update'
    ).length;
    assert.equal(updatesAfter, updatesBefore);
  });

  it('EntityMatcher falls back to name-only update when clean Item slug collides', async () => {
    const itemUpdates: Row[] = [];
    const db = createMockDb(call => {
      if (call.table === 'items' && call.op === 'select') return { data: null, error: null };
      if (call.table === 'master_products' && call.op === 'upsert') {
        return { data: [{ id: 'm-1' }], error: null };
      }
      if (call.table === 'master_products' && call.op === 'select' && call.cols === 'item_id') {
        return { data: { item_id: 'item-1' }, error: null };
      }
      if (call.table === 'items' && call.op === 'update') {
        itemUpdates.push(call.payload ?? {});
        if (call.payload && 'slug' in call.payload) {
          return {
            data: null,
            error: {
              code: '23505',
              message: 'duplicate key value violates unique constraint "items_slug_key"',
            },
          };
        }
        return { data: [{ id: 'item-1' }], error: null };
      }
      return { data: null, error: null };
    });

    const matcher = new EntityMatcher(db.client, passthroughEnricher, { itemModel: 'item' });
    const candidate = normalizer.normalize(
      makeServiceListing({
        title: 'HOSTVN CLOUD 16GB',
        explicitModelKey: 'hostvn:vps-hosting:cloud-16gb',
        explicitVariantName: 'Cloud 16GB',
        explicitSortOrder: 70,
        explicitItemName: 'HOSTVN',
      })
    );
    const res = await matcher.resolveItemAndVariant(candidate, 'cat-vps', 'HOSTVN CLOUD 16GB');
    assert.equal(res.itemId, 'item-1');
    assert.equal(itemUpdates.length, 2, 'retries name-only update after slug collision');
    assert.equal(itemUpdates[0]!.slug, 'hostvn-vps-hosting');
    assert.equal(itemUpdates[0]!.name, 'HOSTVN');
    assert.equal('slug' in itemUpdates[1]!, false);
    assert.equal(itemUpdates[1]!.name, 'HOSTVN');
  });

  it('ShopeeIngestionPipeline passes IngestOptions explicit service overrides through validation and ingestion', async () => {
    let upsertedMaster: Row | undefined;
    const db = createMockDb(call => {
      if (call.table === 'categories' && call.op === 'select') {
        return { data: [{ id: 'cat-vps', slug: 'vps-hosting' }], error: null };
      }
      if (call.table === 'merchants' && call.op === 'upsert') {
        return { data: { id: 'merchant-1' }, error: null };
      }
      if (call.table === 'items' && call.op === 'select') {
        return { data: { id: 'item-hostvn', item_key: 'hostvn:vps-hosting' }, error: null };
      }
      if (call.table === 'master_products' && call.op === 'select') {
        return { data: [], error: null };
      }
      if (call.table === 'master_products' && call.op === 'upsert') {
        upsertedMaster = call.payload;
        return { data: [{ id: 'master-cloud-2gb' }], error: null };
      }
      if (call.table === 'products' && call.op === 'select') {
        return { data: null, error: null };
      }
      if (call.table === 'products' && call.op === 'upsert') {
        return { data: { id: 'prod-1' }, error: null };
      }
      if (call.table === 'record_price_observation' && call.op === 'rpc') {
        return { data: 'inserted', error: null };
      }
      if (call.table === 'price_history' && call.op === 'select') {
        return { data: [], error: null };
      }
      return { data: null, error: null };
    });

    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: db.client, itemModel: 'item' });
    const result = await pipeline.ingestProduct(
      makeServiceListing({
        title: 'HOSTVN CLOUD 2GB',
        itemId: 'hostvn-cloud-2gb',
        priceMin: 180_000,
        priceMax: 180_000,
      }),
      undefined,
      {
        explicitModelKey: 'hostvn:vps-hosting:cloud-2gb',
        explicitVariantName: 'Cloud 2GB',
        explicitSortOrder: 20,
        explicitItemName: 'HOSTVN',
      }
    );

    assert.equal(result.itemId, 'item-hostvn');
    assert.equal(result.masterId, 'master-cloud-2gb');
    assert.equal(upsertedMaster?.model_key, 'hostvn:vps-hosting:cloud-2gb');
    assert.equal(upsertedMaster?.variant_name, 'Cloud 2GB');
    assert.equal(upsertedMaster?.sort_order, 20);
  });

  it('EntityMatcher refuses cross-category and cross-Item hijacking via explicitModelKey', async () => {
    const db = createMockDb(call => {
      if (call.table === 'items' && call.op === 'select') {
        const byId = eqFilter(call, 'id');
        if (byId === 'item-other') {
          return {
            data: { id: 'item-other', item_key: 'bkns:vps-hosting', category_id: 'cat-vps' },
            error: null,
          };
        }
        return {
          data: {
            id: 'item-phone',
            item_key: 'hostvn:vps-hosting',
            category_id: 'cat-smartphones',
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const matcher = new EntityMatcher(db.client, passthroughEnricher, { itemModel: 'item' });
    const vpsCandidate = normalizer.normalize(
      makeServiceListing({
        title: 'HOSTVN CLOUD 16GB',
        explicitModelKey: 'hostvn:vps-hosting:cloud-16gb',
        explicitVariantName: 'Cloud 16GB',
        explicitSortOrder: 70,
        explicitItemName: 'HOSTVN',
      })
    );

    // Cross-category Item with same item_key must be rejected before any variant write.
    await assert.rejects(
      matcher.resolveItemAndVariant(vpsCandidate, 'cat-vps', 'HOSTVN CLOUD 16GB'),
      /Refusing to bind explicit service key/i
    );

    // Foreign itemIdHint pointing at a different item_key must also be rejected.
    await assert.rejects(
      matcher.resolveItemAndVariant(vpsCandidate, 'cat-vps', 'HOSTVN CLOUD 16GB', {
        itemIdHint: 'item-other',
      }),
      /foreign Item/i
    );

    // Manually constructed non-service candidate with explicit_service_key must be rejected.
    await assert.rejects(
      matcher.resolveItemAndVariant(
        { ...vpsCandidate, category_slug: 'earbuds', explicit_service_key: true },
        'cat-earbuds',
        'Earbuds'
      ),
      /non-service category/i
    );

    assert.equal(
      db.calls.some(c => c.op === 'upsert' || c.op === 'update' || c.op === 'insert'),
      false,
      'rejected cross-category/cross-Item attempts must perform no writes'
    );
  });
});

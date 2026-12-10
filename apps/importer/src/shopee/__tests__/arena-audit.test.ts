/**
 * ArenaSpecSyncer.auditCatalogAgainstArenaRegistry (DOS/Rate#422):
 * - reads every master product, past one PostgREST page
 * - the report does not depend on where page boundaries fall
 * - a read error rejects instead of reporting every flagship missing
 */
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import assert from 'node:assert/strict';
import {
  ArenaSpecSyncer,
  UPSTREAM_2026_ARENA_REFERENCE_URLS,
  countPopulatedFieldGroups,
  hasMissingExpectedSpecGroups,
  parseArenaMemoryVariants,
  parseGsmArenaHtmlToSpecs,
  parseGsmArenaBrandCatalogHtml,
  parsePhoneArenaCatalogHtml,
  type ArenaAuditMasterRow,
} from '../arena-spec-syncer.js';

const FULL_SPECS = Object.fromEntries(
  [
    'display',
    'hardware',
    'camera',
    'battery',
    'design',
    'cellular',
    'connectivity',
    'multimedia',
    'availability',
    'regulatory',
  ].map(group => [group, { value: 'x' }])
);

// A fake master_products table that, like PostgREST, never returns more than
// `maxRows` rows per response whatever range is asked for.
function fakeClient(rows: ArenaAuditMasterRow[], maxRows: number, failAtOffset?: number) {
  const calls: Array<[number, number]> = [];
  const client = {
    from: (table: string) => {
      if (table === 'items') {
        return {
          select: (columns: string) => {
            assert.equal(columns, 'id, name, slug, item_key, specifications');
            return {
              order: () => ({
                range: () => Promise.resolve({ data: [], error: null }),
              }),
            };
          },
        };
      }
      assert.equal(table, 'master_products');
      return {
        select: (columns: string) => {
          assert.equal(columns, 'id, name, slug, model_key, specifications');
          return {
            order: (column: string, options: { ascending: boolean }) => {
              assert.equal(column, 'id');
              assert.equal(options.ascending, true);
              return {
                range: (from: number, to: number) => {
                  calls.push([from, to]);
                  if (failAtOffset !== undefined && from >= failAtOffset) {
                    return Promise.resolve({ data: null, error: { message: 'boom' } });
                  }
                  const end = Math.min(to + 1, from + maxRows);
                  return Promise.resolve({ data: rows.slice(from, end), error: null });
                },
              };
            },
          };
        },
      };
    },
  };
  return { client, calls };
}

async function run() {
  console.log('🧪 ArenaSpecSyncer catalog audit suite');
  const syncer = new ArenaSpecSyncer();
  const [first, second] = UPSTREAM_2026_ARENA_REFERENCE_URLS;
  assert.ok(first && second, 'registry has at least two flagships');

  // 2,500 filler masters with full specs, then the two flagships past row 1000:
  // one matched by model_key, one by slug and with incomplete specs.
  const rows: ArenaAuditMasterRow[] = Array.from({ length: 2500 }, (_, i) => ({
    id: `m-${String(i).padStart(5, '0')}`,
    name: `Filler ${i}`,
    model_key: `filler:${i}`,
    slug: `filler-${i}`,
    specifications: FULL_SPECS,
  }));
  rows.push(
    {
      id: 'z-1',
      name: first.name,
      model_key: first.model_key.toUpperCase(),
      specifications: FULL_SPECS,
    },
    {
      id: 'z-2',
      name: second.name,
      model_key: 'other:key',
      slug: second.slug,
      specifications: { display: { size: '6.9' }, camera: {} },
    }
  );

  const capped = fakeClient(rows, 1000);
  const report = await syncer.auditCatalogAgainstArenaRegistry(capped.client);
  assert.ok(capped.calls.length > 3, 'kept reading past the 1000-row cap');
  assert.equal(report.totalArena2026Flagships, UPSTREAM_2026_ARENA_REFERENCE_URLS.length);
  assert.equal(report.presentInDatabase, 2, 'both flagships past row 1000 are found');
  assert.ok(!report.missingFromDatabase.some(m => m.slug === first.slug || m.slug === second.slug));
  assert.equal(report.missingFromDatabase.length, UPSTREAM_2026_ARENA_REFERENCE_URLS.length - 2);
  assert.deepEqual(report.incompleteSpecMasters, [
    { id: 'z-2', name: second.name, model_key: 'other:key', populatedGroups: 1 },
  ]);

  // Same table read with small, uneven pages: identical report.
  const smallPages = fakeClient(rows, 1000);
  assert.deepEqual(await syncer.auditCatalogAgainstArenaRegistry(smallPages.client, 333), report);

  // A read error on a later page rejects; no partial or fabricated report.
  const failing = fakeClient(rows, 1000, 1000);
  await assert.rejects(
    syncer.auditCatalogAgainstArenaRegistry(failing.client),
    /Arena catalog audit: failed to read master_products: boom/
  );

  // An empty catalog is a real result: every flagship is missing.
  const empty = await syncer.auditCatalogAgainstArenaRegistry(fakeClient([], 1000).client);
  assert.equal(empty.presentInDatabase, 0);
  assert.equal(empty.missingFromDatabase.length, UPSTREAM_2026_ARENA_REFERENCE_URLS.length);
  assert.deepEqual(empty.incompleteSpecMasters, []);

  // parseGsmArenaHtmlToSpecs enforces integer RAM/storage bounds, clean TB formatting, and meta URL checks (#831)
  const parsedSpec = parseGsmArenaHtmlToSpecs(
    `<h1 data-spec="modelname">Samsung Galaxy S26 Ultra</h1>
     <td data-spec="internalmemory">0.5GB 0.5GB RAM, 1200GB 12.5GB RAM, 1200GB 16GB RAM</td>`,
    {
      gsmarenaUrl: 'https://www.gsmarena.com/samsung_galaxy_s26_ultra-14015.php',
      phonearenaUrl: 'https://evil.example/phones/Samsung',
    }
  );
  assert.equal(parsedSpec.ramGb, 16);
  assert.equal(parsedSpec.storageGb, 1200);
  assert.equal(parsedSpec.keySpecs.storage, '1200GB');
  assert.equal(
    parsedSpec.gsmarenaUrl,
    'https://www.gsmarena.com/samsung_galaxy_s26_ultra-14015.php'
  );
  assert.equal(parsedSpec.phonearenaUrl, undefined);
  assert.equal(parsedSpec.source, 'gsmarena');

  const parsedTbSpec = parseGsmArenaHtmlToSpecs(
    `<h1 data-spec="modelname">Apple iPad Pro M5</h1>
     <td data-spec="internalmemory">1.5TB 16GB RAM</td>`
  );
  assert.equal(parsedTbSpec.storageGb, 1536);
  assert.equal(parsedTbSpec.keySpecs.storage, '1.5TB');

  // parseGsmArenaBrandCatalogHtml normalizes *.gsmarena.com image URLs and drops non-gsmarena image sources (#831)
  const gsmCatalog = parseGsmArenaBrandCatalogHtml(
    `<ul>
       <li><a href="xiaomi_18_pro-14288.php"><img src="//fdn2.gsmarena.com/vv/bigpic/xiaomi-18.jpg"><span>18 Pro</span></a></li>
       <li><a href="xiaomi_18-14287.php"><img src="https://evil.example/tracker.png"><span>18</span></a></li>
     </ul>`,
    'Xiaomi'
  );
  assert.equal(gsmCatalog.length, 2);
  assert.equal(gsmCatalog[0]?.imageUrl, 'https://fdn2.gsmarena.com/vv/bigpic/xiaomi-18.jpg');
  assert.equal(gsmCatalog[1]?.imageUrl, undefined);

  // parsePhoneArenaCatalogHtml canonicalizes URLs and rejects path traversal outside /phones/ (#831)
  const paCatalog = parsePhoneArenaCatalogHtml(
    `<div>
       <a href="/phones/Apple-iPhone-18-Pro_id12539">Apple iPhone 18 Pro</a>
       <a href="/phones/../../news/leak">Leaked News</a>
     </div>`
  );
  assert.equal(paCatalog.length, 1);
  assert.equal(paCatalog[0]?.url, 'https://www.phonearena.com/phones/Apple-iPhone-18-Pro_id12539');

  // parseArenaMemoryVariants parity across single, slash-grouped, and decimal RAM/storage entries
  assert.deepEqual(parseArenaMemoryVariants('128GB 8GB RAM, 256GB 8GB RAM, 256GB 12GB RAM'), [
    { storageGb: 128, ramGb: 8 },
    { storageGb: 256, ramGb: null },
  ]);
  assert.deepEqual(
    parseArenaMemoryVariants(
      '128GB 6/8GB RAM, 256GB 8GB/12GB RAM, 512GB 16 GB / 16 GB RAM, 1TB 16GB RAM'
    ),
    [
      { storageGb: 128, ramGb: null },
      { storageGb: 256, ramGb: null },
      { storageGb: 512, ramGb: 16 },
      { storageGb: 1024, ramGb: 16 },
    ]
  );

  // parseGsmArenaHtmlToSpecs parity across display, battery, charging, and weight numeric-unit patterns
  const fullNumericSpec = parseGsmArenaHtmlToSpecs(
    `<h1 data-spec="modelname">Pixel 11 Pro</h1>
     <td data-spec="displaysize">6.7 inches</td>
     <td data-spec="displaytype">LTPO OLED, 120Hz</td>
     <td data-spec="displayresolution">1344 x 2992 pixels (~495 ppi density)</td>
     <td data-spec="internalmemory">256GB 12GB RAM, 512GB 16GB RAM</td>
     <td data-spec="batdescription1">5050 mAh</td>
     <td data-spec="batcharging">45W wired</td>
     <td data-spec="weight">199 g</td>`
  );
  assert.equal(fullNumericSpec.screenSizeInch, 6.7);
  assert.equal(fullNumericSpec.specifications.display?.refresh_rate_hz, 120);
  assert.equal(fullNumericSpec.specifications.display?.ppi, 495);
  assert.equal(fullNumericSpec.ramGb, 16);
  assert.equal(fullNumericSpec.storageGb, 512);
  assert.equal(fullNumericSpec.batteryMah, 5050);
  assert.equal(fullNumericSpec.specifications.battery?.fast_charging_w, 45);
  assert.equal(fullNumericSpec.specifications.design?.weight_g, 199);

  // Adversarial 50,000-char inputs must complete linearly (< 50ms) without ReDoS backtracking (#2589)
  const zeros50k = '0'.repeat(50_000) + 'x';
  const zeroSpaces50k = '0 '.repeat(25_000);
  const slashRun50k = '12/'.repeat(16_666);
  const dashZeros50k = '-' + '0'.repeat(50_000) + 'x';
  const tildeZeros50k = '~' + '0'.repeat(50_000) + 'x';
  const parseAdversarial = (
    zeros: string,
    zeroSpaces: string,
    slashRun: string,
    dashZeros: string,
    tildeZeros: string
  ) => {
    assert.deepEqual(parseArenaMemoryVariants(zeros), []);
    assert.deepEqual(parseArenaMemoryVariants(zeroSpaces), []);
    assert.deepEqual(parseArenaMemoryVariants(slashRun), []);
    return parseGsmArenaHtmlToSpecs(
      `<h1 data-spec="modelname">Adversarial Phone</h1>
     <td data-spec="displaysize">${dashZeros}</td>
     <td data-spec="displaytype">${zeros}</td>
     <td data-spec="displayresolution">${tildeZeros}</td>
     <td data-spec="internalmemory">${slashRun}</td>
     <td data-spec="batdescription1">${zeros}</td>
     <td data-spec="batcharging">${tildeZeros}</td>
     <td data-spec="weight">${zeroSpaces}</td>`
    );
  };
  const advSpec = parseAdversarial(
    zeros50k,
    zeroSpaces50k,
    slashRun50k,
    dashZeros50k,
    tildeZeros50k
  );
  assert.equal(advSpec.ramGb, null);
  assert.equal(advSpec.storageGb, null);
  // DOS/Rate#3510: judged by growth, not a millisecond budget.
  assertLinearTime(
    'adversarial arena parse',
    count => {
      const zeros = '0'.repeat(count) + 'x';
      const zeroSpaces = '0 '.repeat(count / 2);
      const slashRun = '12/'.repeat(Math.floor(count / 3));
      const dashZeros = '-' + '0'.repeat(count) + 'x';
      const tildeZeros = '~' + '0'.repeat(count) + 'x';
      return () => parseAdversarial(zeros, zeroSpaces, slashRun, dashZeros, tildeZeros);
    },
    50_000,
    REDOS_LINEAR_OPTIONS
  );

  // Own-property and plain-record guards on spec group helpers (#2740)
  const pollutedKeys: Array<[string, unknown]> = [
    ['display', { size: '6.9' }],
    ['hardware', { chipset: 'ProtoChip' }],
    ['camera', { main_camera: '50 MP' }],
    ['battery', { capacity_mah: 5000 }],
    ['category_slug', 'tvs'],
  ];
  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key] of pollutedKeys) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  try {
    for (const [key, val] of pollutedKeys) {
      Object.defineProperty(Object.prototype, key, {
        value: val,
        configurable: true,
        writable: true,
        enumerable: true,
      });
    }
    assert.equal(countPopulatedFieldGroups({}), 0);
    assert.equal(hasMissingExpectedSpecGroups({}), true);
    assert.equal(countPopulatedFieldGroups({ display: { size: '6.8' } }), 1);
    assert.equal(hasMissingExpectedSpecGroups({ display: { size: '6.8' } }), true);

    const protoObj = {
      category_slug: 'tvs',
      display: { size: '6.9' },
      hardware: { chipset: 'ProtoChip' },
      camera: { main_camera: '50 MP' },
      battery: { capacity_mah: 5000 },
    };
    const inheritedSpecs = Object.create(protoObj) as Record<string, unknown>;
    assert.equal(countPopulatedFieldGroups(inheritedSpecs), 0);
    assert.equal(hasMissingExpectedSpecGroups(inheritedSpecs), true);
  } finally {
    for (const [key] of pollutedKeys) {
      const prev = prevDescriptors.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }

  // Non-record and array inputs/group entries are ignored safely (#2740)
  assert.equal(countPopulatedFieldGroups(null), 0);
  assert.equal(countPopulatedFieldGroups(undefined), 0);
  assert.equal(countPopulatedFieldGroups([] as unknown as Record<string, unknown>), 0);
  assert.equal(countPopulatedFieldGroups('invalid' as unknown as Record<string, unknown>), 0);
  assert.equal(hasMissingExpectedSpecGroups(null), true);
  assert.equal(hasMissingExpectedSpecGroups([] as unknown as Record<string, unknown>), true);
  assert.equal(
    countPopulatedFieldGroups({
      display: ['6.8'],
      hardware: 'chipset',
      camera: null,
      battery: 5000,
      design: { weight_g: 190 },
    }),
    1
  );

  // Circular references in spec field values terminate cleanly (#2740)
  const circularRecord: Record<string, unknown> = {};
  circularRecord.self = circularRecord;
  assert.equal(countPopulatedFieldGroups({ display: { nested: circularRecord } }), 0);

  const circularArray: unknown[] = [];
  circularArray.push(circularArray);
  assert.equal(countPopulatedFieldGroups({ display: { items: circularArray } }), 0);

  const circularPopulated: Record<string, unknown> = {};
  circularPopulated.self = circularPopulated;
  circularPopulated.panel = 'LTPO OLED';
  assert.equal(countPopulatedFieldGroups({ display: { nested: circularPopulated } }), 1);

  // Valid 10-group smartphone and TV specs count accurately (#2740)
  const smartphone10Specs = { category_slug: 'smartphones', ...FULL_SPECS };
  assert.equal(countPopulatedFieldGroups(smartphone10Specs), 10);
  assert.equal(hasMissingExpectedSpecGroups(smartphone10Specs), false);

  const tv10Specs = { category_slug: 'tvs', ...FULL_SPECS };
  assert.equal(countPopulatedFieldGroups(tv10Specs), 10);
  assert.equal(hasMissingExpectedSpecGroups(tv10Specs), false);

  const tvPartialSpecs = { category_slug: 'tvs', display: { size: '65 inch' } };
  assert.equal(countPopulatedFieldGroups(tvPartialSpecs), 1);
  assert.equal(hasMissingExpectedSpecGroups(tvPartialSpecs), false);

  console.log('✅ ArenaSpecSyncer catalog audit suite passed');
}

run().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

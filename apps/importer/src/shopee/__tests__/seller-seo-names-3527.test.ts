/**
 * DOS/Rate#3527: a published name is the thing's name, not the seller's or the listing page's text.
 * - `cleanPlaceDisplayName` on the live place names of Production (read-only sweep, 2026-12-10).
 * - `set-names-from-seeds --clean-names`: the place masters' own names, planned and applied with
 *   the job's dry run, `--expect`, snapshot and revert.
 * - The supplements, cosmetics and mother-baby model drops "Hàng chính hãng" (the seller's claim).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanPlaceDisplayName, stripSellerClaim } from '../display-name-cleanup.js';
import {
  buildNameSnapshot,
  parseNameSnapshot,
  parseSetNamesArgs,
  cleanedNamesByKey,
  setNamesFromSeedsWith,
  type SetNamesArgs,
  type SnapshotWriter,
} from '../jobs/set-names-from-seeds.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';

/* ------------------------------ place names ------------------------------ */

const LIVE_PLACE_NAMES: ReadonlyArray<readonly [string, string]> = [
  [
    'Nha Khoa Otis - Nha Khoa Uy Tín Quận 1 , chuyên nhổ răng khôn, bọc răng sứ, cạo vôi răng, tẩy trắng răng, niềng răng',
    'Nha Khoa Otis',
  ],
  [
    'Nha Khoa DR DEE 143 Tôn Đức Thắng- Đống Đa- Địa chỉ niềng răng và Trồng răng implant uy tín',
    'Nha Khoa DR DEE 143 Tôn Đức Thắng- Đống Đa',
  ],
  ['NĂNG LƯỢNG XANH NT- Chuyên Máy Nước Nóng Năng Lượng Mặt Trời Green envi', 'NĂNG LƯỢNG XANH NT'],
  ['GỪNG SPA - 796 Minh Khai - Chuyên trị đau Vai', 'GỪNG SPA - 796 Minh Khai'],
  ['Dr.Smile- Nha khoa uy tín hàng đầu HN.', 'Dr.Smile'],
  ['Phòng Khám Phụ Khoa Uy Tín', 'Phòng Khám Phụ Khoa'],
  ['Godband Sport - phụ kiện gym, yoga, bóng đá giá rẻ', 'Godband Sport - phụ kiện gym, yoga'],
];

/** Real published names that look alike and must not change. */
const LIVE_PLACE_NAMES_KEPT: readonly string[] = [
  'Trường Mầm Non Chất Lượng Cao Hạnh Phúc - 22 Đ. Nguyễn Hiền, Q.3',
  'Trường Trung học phổ thông chuyên Lê Hồng Phong',
  'Trường THCS Giảng Võ - Phân hiệu 2 - 25 Giang Văn Minh, Giảng Võ, Hà Nội',
  'Phòng khám Chuyên khoa Da liễu Maia&Maia',
  'Gừng Spa',
  'QT-Giỏ Trái Cây Nhập Khẩu Nha Trang',
  'Shinhan Bank Việt Nam - Chi nhánh Bình Dương (Minh Sáng Plaza, 888 Đại lộ Bình Dương, Thuận An)',
  'HSBC Việt Nam - PGD Phan Chu Trinh (Sun Red River, 23 Phan Chu Trinh, Hoàn Kiếm)',
  'California Fitness & Yoga Center Lim Tower Club - 62A Cach Mang Thang 8 St., Q.3',
  'Trung tam luyen thi IELTS Fighter Lo Duc - P. Lò Đúc/230 P. Đống Mác, Hai Bà Trưng',
  'Westcoast International Dental Clinic (West Lake) - Syrena Shopping Center, Quang An',
  'Vinmec Central Park International Hospital - 208 Nguyễn Hữu Cảnh, Bình Thạnh',
  'Nha khoa Kim',
];

test('cleanPlaceDisplayName cuts the SEO text of the live place names', () => {
  for (const [raw, expected] of LIVE_PLACE_NAMES) {
    assert.equal(cleanPlaceDisplayName(raw), expected, raw);
  }
});

test('cleanPlaceDisplayName leaves real names alone, and is idempotent', () => {
  for (const name of LIVE_PLACE_NAMES_KEPT) {
    assert.equal(cleanPlaceDisplayName(name), name, name);
  }
  for (const [raw] of LIVE_PLACE_NAMES) {
    const once = cleanPlaceDisplayName(raw);
    assert.equal(cleanPlaceDisplayName(once), once, raw);
  }
});

test('cleanPlaceDisplayName edge cases: seller words only, whitespace, no letters', () => {
  assert.equal(cleanPlaceDisplayName('  Nha  Khoa   Otis  '), 'Nha Khoa Otis');
  assert.equal(cleanPlaceDisplayName('Uy Tín'), 'Uy Tín');
  // The first segment is the name, even when it is a seller word: only later segments are cut.
  assert.equal(cleanPlaceDisplayName('Hàng Đầu - Uy Tín'), 'Hàng Đầu');
  assert.equal(cleanPlaceDisplayName(' - uy tín'), ' - uy tín'.trim());
  assert.equal(cleanPlaceDisplayName(''), '');
});

/* ------------------------------ the job mode ----------------------------- */

type Row = Record<string, unknown>;
interface Tables {
  master_products: Row[];
  items: Row[];
}

function fakeClient(tables: Tables) {
  const writes: string[] = [];
  const client = {
    from(table: keyof Tables) {
      const rows = tables[table];
      const eq: Array<[string, unknown]> = [];
      let inFilter: [string, unknown[]] | null = null;
      let updateValues: Row | null = null;
      const matching = () =>
        rows
          .filter(r => eq.every(([c, v]) => r[c] === v))
          .filter(r => !inFilter || inFilter[1].includes(r[inFilter[0]]));
      const builder = {
        select(_cols: string) {
          if (updateValues === null) return builder;
          const hit = matching();
          for (const r of hit) Object.assign(r, updateValues);
          if (hit.length > 0) writes.push(`${table}:${hit.map(r => String(r.id)).join(',')}`);
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null });
        },
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          return Promise.resolve({ data: matching().map(r => ({ ...r })), error: null });
        },
        update(values: Row) {
          updateValues = values;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes };
}

const OTIS_KEY =
  'place:nha-khoa-otis-nha-khoa-uy-tin-quan-1-chuyen-nho-rang-khon-boc-rang-su-hcm-q1-2025e2e94f95:standard';
const OTIS_ITEM = OTIS_KEY.slice(0, OTIS_KEY.lastIndexOf(':'));
const OTIS_NAME = LIVE_PLACE_NAMES[0]![0];
const PKK_KEY = 'place:phong-kham-phu-khoa-uy-tin-hanoi-dong-da-a0934c92f436:standard';
const PKK_ITEM = PKK_KEY.slice(0, PKK_KEY.lastIndexOf(':'));
const SHINHAN_KEY = 'shinhan-bank-vietnam:bank-branch-9e28bbcce735:standard';
const PRODUCT_KEY = 'apple:iphone-17-pro:512gb';
const GO_KEY = 'go-healthy:vien-uong-danh-cho-tuoi-teen-nhap-khau-chinh-hang-60-vien:unknown';
const GO_NAME = 'GO Healthy Viên uống dành cho tuổi teen nhập khẩu chính hãng 60 viên';

const fresh = (): Tables => ({
  master_products: [
    {
      id: 'mo',
      model_key: OTIS_KEY,
      name: OTIS_NAME,
      status: 'published',
      item_id: 'io',
      entity_type: 'place',
    },
    {
      id: 'mp',
      model_key: PKK_KEY,
      name: 'Phòng Khám Phụ Khoa Uy Tín',
      status: 'published',
      item_id: 'ip',
      entity_type: 'place',
    },
    {
      id: 'ms',
      model_key: SHINHAN_KEY,
      name: 'Shinhan Bank Việt Nam - Chi nhánh Bình Dương (Minh Sáng Plaza, 888 Đại lộ Bình Dương, Thuận An)',
      status: 'published',
      item_id: 'is',
      entity_type: 'place',
    },
    {
      id: 'mg',
      model_key: GO_KEY,
      name: GO_NAME,
      status: 'published',
      item_id: 'ig',
      entity_type: 'product',
    },
    {
      id: 'mx',
      model_key: PRODUCT_KEY,
      name: 'Apple iPhone 17 Pro 512GB',
      status: 'published',
      item_id: 'ix',
      entity_type: 'product',
    },
  ],
  items: [
    { id: 'io', item_key: OTIS_ITEM, name: OTIS_NAME, status: 'published' },
    { id: 'ip', item_key: PKK_ITEM, name: 'Phòng Khám Phụ Khoa Uy Tín', status: 'published' },
    {
      id: 'is',
      item_key: 'shinhan-bank-vietnam:bank-branch-9e28bbcce735',
      name: 'Shinhan Bank Việt Nam - Chi nhánh Bình Dương (Minh Sáng Plaza, 888 Đại lộ Bình Dương, Thuận An)',
      status: 'published',
    },
    {
      id: 'ig',
      item_key: GO_KEY.slice(0, GO_KEY.lastIndexOf(':')),
      name: GO_NAME,
      status: 'published',
    },
    { id: 'ix', item_key: 'apple:iphone-17-pro', name: 'Apple iPhone 17 Pro', status: 'published' },
  ],
});

const args = (over: Partial<SetNamesArgs> = {}): SetNamesArgs => ({
  keys: [OTIS_KEY, PKK_KEY, SHINHAN_KEY, GO_KEY, PRODUCT_KEY],
  apply: false,
  cleanNames: true,
  ...over,
});

const memoryWriter = (): { writer: SnapshotWriter; saved: () => string } => {
  let text = '';
  return {
    writer: async snapshot => {
      text = JSON.stringify(snapshot);
      return '/memory/snapshot.json';
    },
    saved: () => text,
  };
};

test('--clean-names parses, needs no seed, and refuses --revert', () => {
  const parsed = parseSetNamesArgs(['--clean-names', '--keys', OTIS_KEY]);
  assert.equal(parsed.cleanNames, true);
  assert.deepEqual(parsed.keys, [OTIS_KEY]);
  assert.equal(parseSetNamesArgs(['--keys', OTIS_KEY]).cleanNames, undefined);
  assert.throws(
    () => parseSetNamesArgs(['--clean-names', '--clean-names', '--keys', OTIS_KEY]),
    /repeated/
  );
  assert.throws(
    () => parseSetNamesArgs(['--clean-names', '--revert', 'snap.json']),
    /cannot be used together/
  );
});

test('cleanedNamesByKey cleans places and products and skips other entity types', async () => {
  const tablesOrg = fresh();
  tablesOrg.master_products.push({
    id: 'mh',
    model_key: 'x:hotel-org:standard',
    name: 'Org uy tín - chính hãng',
    status: 'published',
    item_id: null,
    entity_type: 'organization',
  });
  const { client } = fakeClient(tablesOrg);
  const names = await cleanedNamesByKey(client, [
    OTIS_KEY,
    PKK_KEY,
    SHINHAN_KEY,
    PRODUCT_KEY,
    GO_KEY,
    'x:hotel-org:standard',
  ]);
  assert.equal(names.has('x:hotel-org:standard'), false);
  assert.equal(names.get(OTIS_KEY), 'Nha Khoa Otis');
  assert.equal(names.get(PKK_KEY), 'Phòng Khám Phụ Khoa');
  assert.equal(names.get(SHINHAN_KEY), fresh().master_products[2]!.name);
  assert.equal(names.get(GO_KEY), 'GO Healthy Viên uống dành cho tuổi teen nhập khẩu 60 viên');
});

test('dry run plans master and Item for the two place names and the supplement, writes nothing', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const { plan, written } = await setNamesFromSeedsWith(client, args({ expect: 6 }));
  assert.equal(plan.writes.length, 6);
  assert.deepEqual(
    plan.writes.map(w => `${w.table}:${w.to}`).sort(),
    [
      'items:GO Healthy Viên uống dành cho tuổi teen nhập khẩu 60 viên',
      'items:Nha Khoa Otis',
      'items:Phòng Khám Phụ Khoa',
      'master_products:GO Healthy Viên uống dành cho tuổi teen nhập khẩu 60 viên',
      'master_products:Nha Khoa Otis',
      'master_products:Phòng Khám Phụ Khoa',
    ].sort()
  );
  const skip = Object.fromEntries(plan.skipped.map(s => [s.key, s.reason]));
  assert.match(skip[SHINHAN_KEY]!, /already named/);
  assert.match(skip[PRODUCT_KEY]!, /already named/);
  assert.equal(written, 0);
  assert.equal(writes.length, 0);
});

test('--expect that does not match stops before any write', async () => {
  const { client, writes } = fakeClient(fresh());
  await assert.rejects(
    setNamesFromSeedsWith(client, args({ apply: true, expect: 5 }), memoryWriter().writer),
    /does not match the plan/
  );
  assert.equal(writes.length, 0);
});

test('apply renames the names only, keeps key and slug, and the snapshot reverts it', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables);
  const snap = memoryWriter();
  const { written } = await setNamesFromSeedsWith(
    client,
    args({ apply: true, expect: 6 }),
    snap.writer
  );
  assert.equal(written, 6);
  const byId = (id: string) => tables.master_products.find(r => r.id === id)!;
  assert.equal(byId('mo').name, 'Nha Khoa Otis');
  assert.equal(byId('mo').model_key, OTIS_KEY);
  assert.equal(tables.items.find(r => r.id === 'io')!.name, 'Nha Khoa Otis');
  assert.equal(byId('mx').name, 'Apple iPhone 17 Pro 512GB');
  assert.equal(byId('mg').name, 'GO Healthy Viên uống dành cho tuổi teen nhập khẩu 60 viên');
  assert.equal(byId('mg').model_key, GO_KEY);

  const rows = parseNameSnapshot(snap.saved());
  assert.equal(rows.length, 6);
  const again = await setNamesFromSeedsWith(client, args({ expect: 0 }), snap.writer);
  assert.equal(again.plan.writes.length, 0);

  const revert = await setNamesFromSeedsWith(
    client,
    { keys: [], revert: '/memory/snapshot.json', apply: true, expect: 6 },
    memoryWriter().writer,
    undefined,
    async () => snap.saved()
  );
  assert.equal(revert.written, 6);
  assert.equal(byId('mo').name, OTIS_NAME);
  assert.equal(tables.items.find(r => r.id === 'ip')!.name, 'Phòng Khám Phụ Khoa Uy Tín');
});

test('decomposed (NFD) input is cleaned like composed input', () => {
  const nfd = (t: string) => t.normalize('NFD');
  assert.equal(cleanPlaceDisplayName(nfd('Dr.Smile- Nha khoa uy tín hàng đầu HN.')), 'Dr.Smile');
  assert.equal(stripSellerClaim(nfd('Blackmores - Hàng chính hãng')), 'Blackmores');
});

test('an address after a separator stays; a long hostile name is returned as it is, fast', () => {
  assert.equal(
    cleanPlaceDisplayName('Vincom - Địa chỉ: 72 Lê Thánh Tôn'),
    'Vincom - Địa chỉ: 72 Lê Thánh Tôn'
  );
  assert.equal(cleanPlaceDisplayName('Vincom - 72 Địa chỉ 5'), 'Vincom - 72 Địa chỉ 5');
  const hostile = ' -'.repeat(50_000) + 'x';
  const started = Date.now();
  assert.equal(cleanPlaceDisplayName(hostile), hostile.trim());
  assert.ok(Date.now() - started < 500);
  assert.equal(stripSellerClaim('Sản phẩm chính hãng, giá rẻ'), 'Sản phẩm, giá rẻ');
});

test('stripSellerClaim cuts the claim and keeps the name', () => {
  assert.equal(
    stripSellerClaim(GO_NAME),
    'GO Healthy Viên uống dành cho tuổi teen nhập khẩu 60 viên'
  );
  assert.equal(
    stripSellerClaim("Blackmores Men's Multivitamin - Hàng chính hãng"),
    "Blackmores Men's Multivitamin"
  );
  assert.equal(
    stripSellerClaim('[Hàng chính hãng] Fitobimbi Junior Omega'),
    'Fitobimbi Junior Omega'
  );
  assert.equal(stripSellerClaim('Hàng chính hãng'), 'Hàng chính hãng');
  assert.equal(stripSellerClaim('Samsung Galaxy S25'), 'Samsung Galaxy S25');
});

test('a live row that already carries the cleaned name blocks the rename', async () => {
  const tables = fresh();
  tables.master_products.push({
    id: 'mdup',
    model_key: 'place:nha-khoa-otis-other:standard',
    name: 'Nha Khoa Otis',
    status: 'published',
    item_id: 'idup',
    entity_type: 'place',
  });
  const { client } = fakeClient(tables);
  const { plan } = await setNamesFromSeedsWith(client, args({ keys: [OTIS_KEY] }));
  assert.equal(plan.writes.length, 0);
  assert.match(plan.skipped[0]!.reason, /already carries the name/);
});

/* --------------------------- "Hàng chính hãng" --------------------------- */

const normalizer = new ProductNormalizer();
const listing = (title: string, categorySlug: string, brand: string) =>
  ({
    platform: 'shopee',
    itemId: 'x',
    shopId: 's',
    url: 'https://x/y',
    title,
    brand,
    categorySlug,
    priceMin: 300000,
    priceMax: 300000,
    currency: 'VND',
    historicalSold: 0,
    images: [],
    ratingStar: 0,
    ratingCount: 0,
    models: [],
    attributes: [],
    shop: { shopId: 's', name: 'S', isMall: false },
    reviews: [],
  }) as never;

test('supplement titles drop "chính hãng" from the model; the other live keys do not move', () => {
  const key = (title: string, brand: string) =>
    (normalizer.normalize(listing(title, 'supplements', brand)) as { model_key: string }).model_key;
  // The one live key that carried the seller phrase: it sat inside the first ten words.
  assert.equal(
    key(
      'Viên uống dành cho tuổi teen nhập khẩu chính hãng New Zealand GO MULTI TEEN EVERYDAY (60 viên) bổ sung 32 vitamin, khoáng chất và một số dưỡng chất hỗ trợ duy trì và tăng cường sức khỏe cho trẻ ở tuổi tăng trưởng, tuổi dậy thì',
      'GO Healthy'
    ).split(':')[1],
    'vien-uong-danh-cho-tuoi-teen-nhap-khau-new-zealand-60-vien'
  );
  // Live published keys (Production, 2026-12-10): the phrase sat past the key or in a bracket.
  const unchanged: Array<[string, string, string]> = [
    [
      '[MUA 1 TẶNG DẦU GỘI] Siro Ăn Ngon APPETITO FITOBIMBI Hỗ Trợ Tăng Cường Tiêu Hoá, Giúp Trẻ Ngon Miệng Cho Bé Hàng Chính Hãng',
      'Fitobimbi',
      'fitobimbi:siro-an-ngon-appetito-ho-tro-tang-cuong-tieu-hoa:unknown',
    ],
    [
      '[Mua 1 Tặng Dầu Gội] Fitobimbi Junior Omega Hộp 30ml Bổ Sung Giúp Phát Triển Trí Não Cho Bé Tốt Cho Mắt Hàng Chuẩn Công Ty Chính Hãng',
      'Fitobimbi',
      'fitobimbi:junior-omega-hop-30ml-bo-sung-giup-phat-trien-tri:unknown',
    ],
    [
      'Viên Uống OstroVit ADEK Bổ Sung Vitamin A D3 E K2 MK7 Giúp Xương Khớp Chắc Khỏe Tăng Cường Sức Đề Kháng Hỗ Trợ Thị Lực Nhập Khẩu Chính Hãng Ba LAn Hộp 200 Viên',
      'OstroVit',
      'ostrovit:vien-uong-adek-bo-sung-vitamin-a-d3-e-k2-200-vien:unknown',
    ],
  ];
  for (const [title, brand, expected] of unchanged) {
    assert.equal(key(title, brand), expected, title);
  }
  // The claim is dropped here too; the key then joins the published master (DOS/Rate#4647).
  assert.equal(
    key(
      "Viên uống Blackmores Men's Multivitamin For Men hỗ trợ sức khỏe nam giới (50 viên) - Hàng chính hãng",
      'Blackmores'
    ),
    'blackmores:vitamin-tong-hop-ho-tro-suc-khoe-nam-gioi-multivitamin-50-vien:unknown'
  );
});

test('cosmetics and mother-baby: the live drafts keep their keys, a claim inside the head goes', () => {
  const key = (title: string, categorySlug: string) =>
    (normalizer.normalize(listing(title, categorySlug, 'Khác')) as { model_key: string }).model_key;
  assert.equal(
    key('Brother TN-2060 Toner Cho HL-2130DCP-7055 - Hàng Chính Hãng', 'cosmetics'),
    'khac:brother-tn-2060-toner-cho-hl-2130dcp-7055:unknown'
  );
  assert.equal(
    key(
      'Brother TN-2385 Toner Mực Cho Máy In HL-L2321D, HL-2361DN, HL-2366DW, MFC-L2701D, MFC-L2701DW - Hàng Chính Hãng',
      'cosmetics'
    ),
    'khac:brother-tn-2385-toner-muc-cho-may-in-hl-l2321d-hl-2361dn-hl-2366dw:unknown'
  );
  const withClaim = key('Sữa tắm trẻ em chính hãng Dưỡng ẩm 500ml', 'mother-baby').split(':')[1]!;
  assert.doesNotMatch(withClaim, /chinh-hang/);
});

test('a name that is only the seller phrase keeps its model instead of going empty', () => {
  const r = normalizer.normalize(listing('Hàng chính hãng', 'supplements', 'Blackmores')) as {
    model_key: string;
  };
  assert.match(r.model_key, /^blackmores:[a-z0-9-]+:unknown$/);
});

test('buildNameSnapshot is the shape parseNameSnapshot reads', () => {
  const plan = {
    writes: [
      {
        table: 'master_products' as const,
        id: 'mo',
        key: OTIS_KEY,
        from: OTIS_NAME,
        to: 'Nha Khoa Otis',
      },
    ],
    skipped: [],
    notes: [],
  };
  assert.equal(parseNameSnapshot(JSON.stringify(buildNameSnapshot(plan)))[0]!.to, 'Nha Khoa Otis');
});

/**
 * DOS/Rate#2532: 23 published masters had a name cut at an opening parenthesis (`Aqua
 * AQR-M570XA(FS`) and a colour code keyed into the model (`aqua:aqr-t160fabs`), which split one
 * model into a master per colour. The titles below are the live listing titles.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ProductNormalizer,
  dropUnclosedParenthesis,
  stripParenthesisedColourCode,
  trimModelCodeToken,
} from '../product-normalizer.js';

const normalizer = new ProductNormalizer();
const normalize = (title: string, categorySlug: string, extra: Record<string, unknown> = {}) =>
  normalizer.normalize({
    categorySlug,
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 10_000_000,
    priceMax: 10_000_000,
    priceBeforeDiscount: 0,
    currency: 'VND',
    stock: 1,
    historicalSold: 1,
    ratingStar: 5,
    ratingCount: 1,
    images: [],
    models: [],
    attributes: [],
    shop: { shopId: '2' },
    ...extra,
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]);

test('helpers: the colour code leaves the key and the parenthesis stays closed', () => {
  assert.equal(stripParenthesisedColourCode('AQR-T160FA(BS)'), 'AQR-T160FA');
  assert.equal(stripParenthesisedColourCode('GR-RT236WE-PMV(68)'), 'GR-RT236WE-PMV');
  assert.equal(stripParenthesisedColourCode('AW-M1100PV(MK)'), 'AW-M1100PV');
  // Unchanged: no group, a long group, too little left, no digit left.
  for (const sku of ['AQR-T160FA', 'AB1(CD)', 'ABCDEF(GH)', 'X-Y(1234567)', 'AQR-M570XA(FS']) {
    assert.equal(stripParenthesisedColourCode(sku), sku, sku);
  }
  assert.equal(trimModelCodeToken('AQR-M570XA(FS)'), 'AQR-M570XA(FS)');
  assert.equal(trimModelCodeToken('AQR-M570XA(FS),'), 'AQR-M570XA(FS)');
  assert.equal(trimModelCodeToken('(AQR-M570XA)'), 'AQR-M570XA');
  assert.equal(trimModelCodeToken('AQR-M570XA.'), 'AQR-M570XA');
  assert.equal(dropUnclosedParenthesis('Combo Lux500 (Internet'), 'Combo Lux500');
  assert.equal(dropUnclosedParenthesis('Super300 Biz Plus (300Mbps'), 'Super300 Biz Plus');
  assert.equal(dropUnclosedParenthesis('Phone (3a)'), 'Phone (3a)');
  assert.equal(dropUnclosedParenthesis('Combo Lux500'), 'Combo Lux500');
});

test('refrigerators and washers: one model keys once, whatever colour code the title carries', () => {
  const cases: ReadonlyArray<readonly [string, string, string, string]> = [
    [
      'refrigerators',
      'Tủ lạnh Aqua Inverter 506 lít AQR-M570XA(FS)',
      'aqua:aqr-m570xa:unknown',
      'Aqua AQR-M570XA',
    ],
    [
      'refrigerators',
      'Tủ lạnh Aqua AQR-M570XA(FS) 4 cửa 502 lít màu đen',
      'aqua:aqr-m570xa:unknown',
      'Aqua AQR-M570XA',
    ],
    [
      'refrigerators',
      'Tủ lạnh AQUA 130 lít AQR-T160FA(BS) màu đen',
      'aqua:aqr-t160fa:unknown',
      'Aqua AQR-T160FA',
    ],
    [
      'refrigerators',
      '[SẢN PHẨM MỚI 2025I] Tủ lạnh AQUA 130 lít ngăn đá trên AQR-T160FA(GG) - Màu Be - Freeship toàn quốc',
      'aqua:aqr-t160fa:unknown',
      'Aqua AQR-T160FA',
    ],
    [
      'refrigerators',
      '[SẢN PHẨM MỚI 2025] Tủ lạnh AQUA 130 lít ngăn đá trên AQR-T160FA(PS) - Màu hồng - Có hỗ trợ đổi màu',
      'aqua:aqr-t160fa:unknown',
      'Aqua AQR-T160FA',
    ],
    [
      'refrigerators',
      'Tủ lạnh AQUA 130 lít AQR-T160FA',
      'aqua:aqr-t160fa:unknown',
      'Aqua AQR-T160FA',
    ],
    [
      'refrigerators',
      'Tủ lạnh Toshiba Inverter 182 lít GR-RT236WE-PMV(68)',
      'toshiba:gr-rt236we-pmv:unknown',
      'Toshiba GR-RT236WE-PMV',
    ],
    [
      'washing-machines',
      'Máy giặt Toshiba 10 kg AW-M1100PV(MK)',
      'toshiba:aw-m1100pv:unknown',
      'Toshiba AW-M1100PV',
    ],
    ['washing-machines', 'Aqua 7.2 Kg AWM72-316K(S)', 'aqua:awm72-316k:unknown', 'Aqua AWM72-316K'],
  ];
  for (const [category, title, key, name] of cases) {
    const result = normalize(title, category);
    assert.equal(result.model_key, key, title);
    assert.equal(result.name, name, title);
    assert.doesNotMatch(result.name, /\(/, title);
  }
});

test('FPT Telecom plans keep the plan name without the cut parenthesis', () => {
  // Without an explicit key (a title the crawler gives no plan key): name and key follow the title.
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    [
      'FPT Combo Lux500 (Internet + Truyền hình)',
      'FPT Telecom Combo Lux500',
      'fpt-telecom:combo-lux500:unknown',
    ],
    [
      'FPT Super300 Biz Plus (300Mbps + IP Tĩnh)',
      'FPT Telecom Super300 Biz Plus',
      'fpt-telecom:super300-biz-plus:unknown',
    ],
  ];
  for (const [title, name, key] of cases) {
    const result = normalize(title, 'internet-telecom');
    assert.equal(result.name, name, title);
    assert.equal(result.model_key, key, title);
    assert.doesNotMatch(result.name, /\(/, title);
  }
});

test('the 8 cut FPT masters carry explicit keys, so their keys do not move', () => {
  // Production: all 8 have model_key fpt-telecom:internet:<plan> under the Item
  // fpt-telecom:internet, a shape only an explicit key gives (the title path gives
  // fpt-telecom:<plan>:unknown). The crawler's explicit key wins over the model, so only the
  // name changes and no re-key is needed.
  const plans: ReadonlyArray<readonly [string, string, string]> = [
    [
      'FPT Combo F-Game (Internet + Game)',
      'fpt-telecom:internet:combo-f-game',
      'FPT Telecom Combo F-Game',
    ],
    [
      'FPT Combo GIGA-V.VIP (Internet + Truyền hình)',
      'fpt-telecom:internet:combo-giga-vvip',
      'FPT Telecom Combo GIGA-V.VIP',
    ],
    [
      'FPT Combo Lux500 (Internet + Truyền hình)',
      'fpt-telecom:internet:combo-lux500',
      'FPT Telecom Combo Lux500',
    ],
    [
      'FPT Combo Lux800 (Internet + Truyền hình)',
      'fpt-telecom:internet:combo-lux800',
      'FPT Telecom Combo Lux800',
    ],
    [
      'FPT Combo META-V.VIP (Internet + Truyền hình)',
      'fpt-telecom:internet:combo-meta-vvip',
      'FPT Telecom Combo META-V.VIP',
    ],
    [
      'FPT Combo SKY-V.VIP (Internet + Truyền hình)',
      'fpt-telecom:internet:combo-sky-vvip',
      'FPT Telecom Combo SKY-V.VIP',
    ],
    [
      'FPT Super300 Biz Plus (300Mbps + IP Tĩnh)',
      'fpt-telecom:internet:super300-biz-plus',
      'FPT Telecom Super300 Biz Plus',
    ],
    [
      'FPT Super500 Biz Plus (500Mbps + IP Tĩnh)',
      'fpt-telecom:internet:super500-biz-plus',
      'FPT Telecom Super500 Biz Plus',
    ],
  ];
  for (const [title, explicitModelKey, name] of plans) {
    const result = normalize(title, 'internet-telecom', { explicitModelKey });
    assert.equal(result.model_key, explicitModelKey, title);
    assert.equal(result.name, name, title);
  }
});

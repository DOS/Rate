import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// DOS/Rate#2796: `cs.json` copied English values (price chips, the deals rank
// badge, Official Mall, ...). A user-facing cs value must differ from en.

type Tree = { [key: string]: string | Tree };
const load = (locale: string): Tree =>
  JSON.parse(
    readFileSync(
      new URL(`../../../locales/${locale}.json`, import.meta.url),
      'utf8'
    )
  ) as Tree;

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    if (typeof value === 'string') out.set(`${prefix}${key}`, value);
    else for (const [k, v] of flatten(value, `${prefix}${key}.`)) out.set(k, v);
  }
  return out;
}

const en = flatten(load('en'));
const cs = flatten(load('cs'));

// Values that are the same word or token in Czech: brands, API terms, symbols.
const SAME_IN_CZECH = new Set([
  'API',
  'ID',
  'N/A',
  'ANC',
  'Video',
  'Expert',
  '4G LTE',
  'Rate.vn',
  'GitHub Issues',
  'REST API v1',
  '123456',
  '{stars}★',
  '{items} · {reviews}',
  '{nameA} vs {nameB} | Rate.vn',
  '{names} | Rate.vn',
]);

test('no user-facing cs value equals its en value', () => {
  const copied = [...cs]
    .filter(([key, value]) => en.get(key) === value)
    // `developers.*` is the API reference: technical text kept as is.
    .filter(([key]) => !key.startsWith('developers.'))
    .filter(([, value]) => !SAME_IN_CZECH.has(value))
    .map(([key, value]) => `${key} = ${value}`);
  assert.deepEqual(copied, []);
});

test('cs price presets and chips use mil./tis. and one ₫ sign', () => {
  const priceKeys = [...cs.keys()].filter(
    (key) =>
      (key.startsWith('catalog.schemas.') && key.includes('.presets.')) ||
      key.startsWith('leaderboard.price') ||
      key.startsWith('catalog.page.chipPrice') ||
      key === 'catalog.sidebar.priceMillionUnit'
  );
  assert.ok(priceKeys.length >= 80, `found ${priceKeys.length} price keys`);
  for (const key of priceKeys) {
    const value = cs.get(key) ?? '';
    assert.doesNotMatch(value, /\bVND\b/, key);
    assert.doesNotMatch(value, /\d\s?[MK]\b|\{amount\}[MK]|^M\b/, key);
    if (/\d|\{amount\}|mil\.|tis\./.test(value)) assert.match(value, /₫/, key);
  }
  assert.equal(cs.get('catalog.page.chipPriceMillion'), '{amount} mil. ₫');
  assert.equal(cs.get('catalog.page.chipPriceThousand'), '{amount} tis. ₫');
  assert.equal(cs.get('catalog.page.chipPriceMillionPlus'), '{amount}+ mil. ₫');
  assert.equal(cs.get('catalog.page.chipPriceZero'), '0 ₫');
  assert.equal(cs.get('catalog.sidebar.priceMillionUnit'), 'mil. ₫');
});

test('the cs deals rank badge and Official Mall badge are Czech', () => {
  assert.equal(cs.get('deals.rankDealBadge'), '#{rank} Nabídka');
  assert.equal(cs.get('homePage.officialMallBadge'), 'Oficiální obchod');
  assert.doesNotMatch(
    [...cs.values()].join('\n'),
    /Pouze Official Mall/,
    'item page filter reads Czech'
  );
});

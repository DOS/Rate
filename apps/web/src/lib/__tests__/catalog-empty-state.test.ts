import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';

const here = path.dirname(fileURLToPath(import.meta.url));

// DOS/Rate#2201: a category without any item (banks today) printed
// "Bộ khung ... cho Ngân hàng () đã sẵn sàng" because it has no default brands.
const locales = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
} as const;

function page(messages: unknown): Record<string, string> {
  // The empty-state copy lives in the catalog page namespace.
  const found: Record<string, string>[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    if (typeof rec.emptySyncingDesc === 'string') {
      found.push(rec as Record<string, string>);
    }
    for (const v of Object.values(rec)) walk(v);
  };
  walk(messages);
  assert.equal(found.length, 1, 'one catalog page namespace expected');
  return found[0]!;
}

for (const [locale, messages] of Object.entries(locales)) {
  const copy = page(messages);
  const noBrands = copy.emptySyncingDescNoBrands;
  assert.ok(noBrands, `${locale} emptySyncingDescNoBrands is missing`);
  assert.match(noBrands, /\{title\}/, locale);
  assert.ok(!/[()]/.test(noBrands), `${locale} copy must not print brackets`);
  assert.ok(!/\{brands\}/.test(noBrands), locale);
  assert.ok(
    copy.browseLeaderboardBtn,
    `${locale} browseLeaderboardBtn missing`
  );
  assert.ok(!/[–—]/.test(noBrands + copy.browseLeaderboardBtn));
}

// The page picks the bracket-free copy when the category has no brands, and
// sends an empty category to the rankings rather than to smartphones.
const src = fs.readFileSync(
  path.join(here, '../../app/[locale]/smartphones/page.tsx'),
  'utf8'
);
assert.ok(src.includes('schema.defaultBrands.length > 0'));
assert.ok(src.includes("t('page.emptySyncingDescNoBrands'"));
assert.ok(src.includes("t('page.browseLeaderboardBtn')"));

console.log('catalog-empty-state tests passed');

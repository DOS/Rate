import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  itemSizePanelPath,
  type ItemSizePanelData,
} from '../../../lib/item-size-panel';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const LOCALES = ['vi', 'en'] as const;

function makeProduct(
  overrides: Partial<ItemSizePanelData['product']> = {}
): ItemSizePanelData['product'] {
  return {
    id: 'item-1',
    slug: 'vcb-phat-loc-12m',
    name: 'Raw Product Name',
    brand: 'Vietcombank',
    model_key: 'vcb:phat-loc:12m',
    image: null,
    ...overrides,
  };
}

async function main() {
  console.warn(
    'Testing ItemLazySizePanel display_name resolution and locale forwarding (#2483)'
  );

  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }

  const { resolveSizePanelName } = await import('../item/ItemLazySizePanel');

  // 1. itemSizePanelPath 1-arg and locale variants
  assert.equal(
    itemSizePanelPath('apple-iphone-16-256gb'),
    '/api/v1/rate/item-size/apple-iphone-16-256gb',
    '1-arg itemSizePanelPath must remain backwards compatible without query string'
  );
  assert.equal(
    itemSizePanelPath('apple-iphone-16-256gb', ''),
    '/api/v1/rate/item-size/apple-iphone-16-256gb',
    'Empty string locale must omit query string'
  );
  assert.equal(
    itemSizePanelPath('apple-iphone-16-256gb', '   \t '),
    '/api/v1/rate/item-size/apple-iphone-16-256gb',
    'Whitespace-only locale must omit query string'
  );
  for (const locale of LOCALES) {
    assert.equal(
      itemSizePanelPath('apple-iphone-16-256gb', locale),
      `/api/v1/rate/item-size/apple-iphone-16-256gb?locale=${locale}`,
      `itemSizePanelPath must forward supported locale ${locale}`
    );
  }
  assert.equal(
    itemSizePanelPath('apple-iphone-16-256gb', 'en-US'),
    '/api/v1/rate/item-size/apple-iphone-16-256gb?locale=en',
    'Regional locale en-US must normalize via toFormatLocale to en'
  );
  assert.equal(
    itemSizePanelPath('apple-iphone-16-256gb', 'fr'),
    '/api/v1/rate/item-size/apple-iphone-16-256gb?locale=vi',
    'Invalid locale fr must fall back via toFormatLocale to vi'
  );

  // 2. resolveSizePanelName precedence across vi and en
  const localizedNames = {
    vi: '  Localized Name VI  ',
    en: '  Localized Name EN  ',
  };

  for (const locale of LOCALES) {
    assert.equal(
      resolveSizePanelName(
        makeProduct({
          display_name: '  API Display Name  ',
          display_names: localizedNames,
        }),
        locale
      ),
      'API Display Name',
      `${locale}: trimmed display_name must take highest precedence`
    );

    assert.equal(
      resolveSizePanelName(
        makeProduct({
          display_name: '   ',
          display_names: localizedNames,
        }),
        locale
      ),
      `Localized Name ${locale.toUpperCase()}`,
      `${locale}: blank display_name must fall back to trimmed display_names[${locale}]`
    );

    assert.equal(
      resolveSizePanelName(
        makeProduct({
          display_names: localizedNames,
        }),
        locale
      ),
      `Localized Name ${locale.toUpperCase()}`,
      `${locale}: missing display_name must fall back to trimmed display_names[${locale}]`
    );

    assert.equal(
      resolveSizePanelName(
        makeProduct({
          display_name: ' ',
          display_names: {
            ...localizedNames,
            [locale]: '   ',
          },
        }),
        locale
      ),
      'Raw Product Name',
      `${locale}: blank display_name and blank display_names[${locale}] must fall back to product.name`
    );

    assert.equal(
      resolveSizePanelName(makeProduct(), locale),
      'Raw Product Name',
      `${locale}: missing display_name and display_names must fall back to product.name`
    );
  }

  assert.equal(
    resolveSizePanelName(
      makeProduct({ display_names: localizedNames }),
      'en-US'
    ),
    'Localized Name EN',
    'resolveSizePanelName must normalize regional locale via toFormatLocale'
  );
  assert.equal(
    resolveSizePanelName(
      makeProduct({ display_names: localizedNames }),
      'cs-CZ'
    ),
    'Localized Name VI',
    'resolveSizePanelName must normalize unsupported cs-CZ locale to vi'
  );
  assert.equal(
    resolveSizePanelName(makeProduct({ display_names: localizedNames }), 'de'),
    'Localized Name VI',
    'resolveSizePanelName must normalize unsupported locale to vi'
  );

  // 3. Source contracts on ItemLazySizePanel.tsx, item-size-panel.ts, and this test
  const lazySrc = readFileSync(
    join(webSrcDir, 'components/product/item/ItemLazySizePanel.tsx'),
    'utf8'
  );
  const libSrc = readFileSync(
    join(webSrcDir, 'lib/item-size-panel.ts'),
    'utf8'
  );
  const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  for (const [label, src] of [
    ['ItemLazySizePanel.tsx', lazySrc],
    ['item-size-panel.ts', libSrc],
    ['item-lazy-size-display-name.test.ts', testSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
  }

  assert.match(
    lazySrc,
    /\$\{slug\}\\0\$\{toFormatLocale\(locale\)\}/,
    'ItemLazySizePanel.tsx must key inFlight by ${slug}\\0${toFormatLocale(locale)}'
  );
  assert.match(
    lazySrc,
    /fetch\(itemSizePanelPath\(slug,\s*locale\),\s*\{\s*redirect:\s*'error'\s*\}\)/,
    'ItemLazySizePanel.tsx loadSize must pass locale to itemSizePanelPath with redirect: error'
  );
  assert.match(
    lazySrc,
    /\[slug,\s*attempt,\s*resolvedLocale\]/,
    'ItemLazySizePanel.tsx useSizePanel useEffect deps must include resolvedLocale'
  );
  assert.match(
    lazySrc,
    /state\.slug === slug && state\.locale === resolvedLocale/,
    'ItemLazySizePanel.tsx useSizePanel must reset stale data when locale changes'
  );

  console.warn(
    '  OK: ItemLazySizePanel display_name and locale forwarding checks passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

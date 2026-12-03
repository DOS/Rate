import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import JsonLd, { serializeJsonLd } from '../JsonLd';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const MIGRATED_PAGES = [
  'app/[locale]/page.tsx',
  'app/[locale]/smartphones/page.tsx',
  'app/[locale]/compare/[versus]/page.tsx',
  'app/[locale]/leaderboard/page.tsx',
  'app/[locale]/merchants/[id]/page.tsx',
] as const;

function main() {
  console.warn('Running JsonLd SEO component unit tests (DOS/Rate#2553)...');

  // 1. serializeJsonLd escapes HTML delimiters, ampersands, and Unicode line separators.
  const lineSep = String.fromCharCode(0x2028);
  const paraSep = String.fromCharCode(0x2029);
  const payload = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: `Rate <script>alert("xss")</script> & More ${lineSep}line ${paraSep}para`,
    nested: {
      html: '<a href="https://rate.vn?a=1&b=2">Compare > All</a>',
    },
  };

  const serialized = serializeJsonLd(payload);
  assert.equal(serialized.includes('<'), false, 'must escape <');
  assert.equal(serialized.includes('>'), false, 'must escape >');
  assert.equal(serialized.includes('&'), false, 'must escape &');
  assert.equal(serialized.includes(lineSep), false, 'must escape U+2028');
  assert.equal(serialized.includes(paraSep), false, 'must escape U+2029');

  assert.ok(serialized.includes('\\u003c'), 'must emit \\u003c for <');
  assert.ok(serialized.includes('\\u003e'), 'must emit \\u003e for >');
  assert.ok(serialized.includes('\\u0026'), 'must emit \\u0026 for &');
  assert.ok(serialized.includes('\\u2028'), 'must emit \\u2028 for U+2028');
  assert.ok(serialized.includes('\\u2029'), 'must emit \\u2029 for U+2029');
  assert.deepEqual(
    JSON.parse(serialized),
    payload,
    'serialized JSON-LD must parse back to original payload'
  );

  // undefined -> 'null'
  assert.equal(serializeJsonLd(undefined), 'null');

  // 2. Rendering <JsonLd data={...} /> produces <script type="application/ld+json"> with escaped JSON.
  const html = renderToStaticMarkup(
    React.createElement(JsonLd, { data: payload })
  );
  const prefix = '<script type="application/ld+json">';
  const suffix = '</script>';
  assert.ok(
    html.startsWith(prefix) && html.endsWith(suffix),
    `expected <script type="application/ld+json">...</script>, got: ${html}`
  );

  const innerJson = html.slice(prefix.length, html.length - suffix.length);
  assert.equal(
    innerJson.includes('</script>'),
    false,
    'inner JSON-LD must never contain raw closing </script> tag'
  );
  assert.equal(
    innerJson.includes('<'),
    false,
    'rendered inner JSON must escape <'
  );
  assert.equal(
    innerJson.includes('>'),
    false,
    'rendered inner JSON must escape >'
  );
  assert.equal(
    innerJson.includes('&'),
    false,
    'rendered inner JSON must escape &'
  );
  assert.deepEqual(
    JSON.parse(innerJson),
    payload,
    'rendered JSON-LD script content must parse back to original data'
  );

  // 3. Static source checks: 5 migrated pages use <JsonLd /> and drop manual script tags.
  for (const relPath of MIGRATED_PAGES) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.ok(
      src.includes("import JsonLd from '@/components/seo/JsonLd';"),
      `${relPath} must import JsonLd from '@/components/seo/JsonLd'`
    );
    assert.ok(
      src.includes('<JsonLd '),
      `${relPath} must render <JsonLd ... />`
    );
    assert.equal(
      src.includes('type="application/ld+json"'),
      false,
      `${relPath} must not contain manual type="application/ld+json" script tags`
    );
    assert.equal(
      src.includes('dangerouslySetInnerHTML'),
      false,
      `${relPath} must not contain dangerouslySetInnerHTML JSON-LD blocks`
    );
  }

  // 4. Legacy unreferenced react.svg asset is removed.
  const legacyReactSvg = join(webSrcDir, 'app/style/react.svg');
  assert.equal(
    existsSync(legacyReactSvg),
    false,
    'apps/web/src/app/style/react.svg must be deleted'
  );

  console.warn('  JsonLd SEO component unit tests passed');
}

main();

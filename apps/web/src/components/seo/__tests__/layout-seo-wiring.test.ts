import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import JsonLd, { serializeJsonLd } from '../JsonLd';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

describe('Layout SEO wiring, JsonLd hardening, and /llms-full.txt link (DOS/Rate#3290)', () => {
  it('wires buildRobotsMetadata() in apps/web/src/app/[locale]/layout.tsx generateMetadata', () => {
    const layoutSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/layout.tsx'),
      'utf8'
    );

    assert.match(
      layoutSrc,
      /import\s*\{[^}]*\bbuildRobotsMetadata\b[^}]*\}\s*from\s*'@\/lib\/seo';/,
      'layout.tsx must import buildRobotsMetadata from @/lib/seo'
    );
    assert.match(
      layoutSrc,
      /export async function generateMetadata[\s\S]*?buildRobotsMetadata\(\)/,
      'layout.tsx generateMetadata() must call buildRobotsMetadata()'
    );
    assert.match(
      layoutSrc,
      /robots:\s*\{[\s\S]*?googleBot:\s*\{[\s\S]*?'max-image-preview'[\s\S]*?'max-snippet'[\s\S]*?'max-video-preview'/,
      'layout.tsx must wire max-image-preview, max-snippet, and max-video-preview from buildRobotsMetadata()'
    );
    assert.equal(
      layoutSrc.includes('IconSprite'),
      false,
      'layout.tsx must not add IconSprite'
    );
    assert.ok(
      layoutSrc.includes('PAGE_META_CSP') &&
        layoutSrc.includes('THEME_INIT_SCRIPT'),
      'layout.tsx must keep PAGE_META_CSP and THEME_INIT_SCRIPT intact'
    );
  });

  it('hardens serializeJsonLd against circular references, throwing getters, revoked Proxies, and BigInt', () => {
    // Circular reference
    const circular: Record<string, unknown> = { '@type': 'Thing' };
    circular.self = circular;
    assert.equal(serializeJsonLd(circular), 'null');

    // Throwing getter
    const throwingGetter = {
      get name(): string {
        throw new Error('getter failure');
      },
    };
    assert.equal(serializeJsonLd(throwingGetter), 'null');

    // Revoked Proxy
    const { proxy, revoke } = Proxy.revocable({ '@type': 'WebSite' }, {});
    revoke();
    assert.equal(serializeJsonLd(proxy), 'null');

    // BigInt
    assert.equal(serializeJsonLd(BigInt(42)), 'null');
    assert.equal(serializeJsonLd({ count: BigInt(100) }), 'null');

    // Non-JSON primitives returning undefined from JSON.stringify
    assert.equal(serializeJsonLd(undefined), 'null');
    assert.equal(serializeJsonLd(Symbol('rate')), 'null');
    assert.equal(
      serializeJsonLd(() => 'fn'),
      'null'
    );

    // <JsonLd /> renders safe null JSON-LD script instead of throwing during SSR
    const html = renderToStaticMarkup(
      React.createElement(JsonLd, { data: circular })
    );
    assert.equal(html, '<script type="application/ld+json">null</script>');
  });

  it('keeps </script>, <, >, &, U+2028, and U+2029 escaping in serializeJsonLd', () => {
    const lineSep = String.fromCharCode(0x2028);
    const paraSep = String.fromCharCode(0x2029);
    const payload = {
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: `Rate</script><img src=x onerror=1>&test${lineSep}a${paraSep}b`,
    };

    const out = serializeJsonLd(payload);
    assert.equal(out.includes('</script>'), false);
    assert.equal(out.includes('<'), false);
    assert.equal(out.includes('>'), false);
    assert.equal(out.includes('&'), false);
    assert.equal(out.includes(lineSep), false);
    assert.equal(out.includes(paraSep), false);
    assert.ok(out.includes('\\u003c'));
    assert.ok(out.includes('\\u003e'));
    assert.ok(out.includes('\\u0026'));
    assert.ok(out.includes('\\u2028'));
    assert.ok(out.includes('\\u2029'));
    assert.deepEqual(JSON.parse(out), payload);
  });

  it('links /llms-full.txt alongside /llms.txt in developers/page.tsx', () => {
    const developersSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/developers/page.tsx'),
      'utf8'
    );

    assert.match(
      developersSrc,
      /href="\/llms\.txt"[\s\S]{0,400}href="\/llms-full\.txt"[\s\S]{0,120}target="_blank"[\s\S]{0,120}rel="noopener noreferrer"[\s\S]{0,40}>[\s\S]{0,40}\/llms-full\.txt[\s\S]{0,40}<\/a>/,
      'developers/page.tsx must render a plain /llms-full.txt link alongside /llms.txt'
    );
  });
});

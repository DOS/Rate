import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import RateWordmark from '../RateWordmark';

const testDir = dirname(fileURLToPath(import.meta.url));
const localesDir = join(testDir, '..', '..', '..', '..', 'locales');

const URL_OR_EMAIL_RATE_VN_RE =
  /(?:https?:\/\/[a-z0-9.-]*rate\.vn[^\s"'`]*|[a-z0-9._%+-]+@rate\.vn|(?:^|[\s(])(?:[a-z0-9-]+\.)?rate\.vn\/[^\s"'`)]*)/gi;

function collectLeafEntries(
  value: unknown,
  prefix = '',
  out: Array<[string, string]> = []
): Array<[string, string]> {
  if (typeof value === 'string') {
    out.push([prefix, value]);
    return out;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectLeafEntries(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
  return out;
}

function collectKeySet(
  value: unknown,
  prefix = '',
  out: Set<string> = new Set()
): Set<string> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        collectKeySet(v, next, out);
      } else {
        out.add(next);
      }
    }
  }
  return out;
}

describe('Rate brand name guard (#4672)', () => {
  it('renders RateWordmark with "Rate" and never "Rate.vn"', () => {
    for (const tone of ['ink', 'light'] as const) {
      const html = renderToStaticMarkup(createElement(RateWordmark, { tone }));
      assert.ok(
        html.includes('<span class="rate-wordmark-name">Rate</span>'),
        `RateWordmark(${tone}) must render "Rate" in .rate-wordmark-name`
      );
      assert.equal(
        html.includes('Rate.vn'),
        false,
        `RateWordmark(${tone}) must not render "Rate.vn"`
      );
    }
  });

  it('keeps vi.json and en.json in 100% key parity with no user-facing Rate.vn brand leaks', () => {
    const viCatalog: unknown = JSON.parse(
      readFileSync(join(localesDir, 'vi.json'), 'utf8')
    );
    const enCatalog: unknown = JSON.parse(
      readFileSync(join(localesDir, 'en.json'), 'utf8')
    );

    const viKeys = collectKeySet(viCatalog);
    const enKeys = collectKeySet(enCatalog);

    const missingInEn = [...viKeys].filter((k) => !enKeys.has(k));
    const missingInVi = [...enKeys].filter((k) => !viKeys.has(k));
    assert.deepEqual(
      missingInEn,
      [],
      `vi.json keys missing in en.json: ${missingInEn.join(', ')}`
    );
    assert.deepEqual(
      missingInVi,
      [],
      `en.json keys missing in vi.json: ${missingInVi.join(', ')}`
    );

    for (const [locale, catalog] of [
      ['vi.json', viCatalog],
      ['en.json', enCatalog],
    ] as const) {
      const leaks: string[] = [];
      for (const [key, text] of collectLeafEntries(catalog)) {
        const withoutUrlsAndEmails = text.replace(URL_OR_EMAIL_RATE_VN_RE, '');
        if (/Rate\.vn|RATE\.VN/.test(withoutUrlsAndEmails)) {
          leaks.push(`${locale}:${key} => ${text}`);
        }
      }
      assert.deepEqual(
        leaks,
        [],
        `Found user-facing Rate.vn brand leaks in ${locale}:\n${leaks.join('\n')}`
      );
    }
  });
});

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { siteJsonLd } from '../seo';

// DOS/Rate#2797: the breadcrumb `aria-label` and the home JSON-LD `knowsAbout`
// were English in every locale.

const srcRoot = fileURLToPath(new URL('../../', import.meta.url));
const localesRoot = fileURLToPath(
  new URL('../../../locales/', import.meta.url)
);

function tsxFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== '__tests__' && name !== 'node_modules') tsxFiles(full, out);
    } else if (name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

const readLocale = (locale: string): Record<string, Record<string, unknown>> =>
  JSON.parse(readFileSync(join(localesRoot, `${locale}.json`), 'utf8'));

test('no <nav> renders a literal aria-label', () => {
  const offenders = tsxFiles(srcRoot).filter((file) =>
    /<nav\b[^>]*?\baria-label=(?:"|')/s.test(readFileSync(file, 'utf8'))
  );
  assert.deepEqual(offenders, []);
});

test('every breadcrumb namespace has the label in en, cs and vi', () => {
  const expected = {
    en: 'Breadcrumb',
    cs: 'Drobečková navigace',
    vi: 'Đường dẫn',
  };
  for (const [locale, label] of Object.entries(expected)) {
    const messages = readLocale(locale);
    for (const ns of ['compare', 'leaderboard', 'merchants', 'productDetail']) {
      assert.equal(messages[ns]?.breadcrumbAriaLabel, label, `${locale}.${ns}`);
    }
  }
});

test('siteJsonLd knowsAbout follows the list it is given and defaults to English', () => {
  const graphOf = (data: ReturnType<typeof siteJsonLd>) =>
    data['@graph'].find((node) => node['@type'] === 'Organization') as {
      knowsAbout: string[];
    };
  const given = ['A', 'B'];
  assert.deepEqual(graphOf(siteJsonLd('cs', 'x', given)).knowsAbout, given);
  assert.equal(
    graphOf(siteJsonLd('en', 'x')).knowsAbout[0],
    'Consumer electronics reviews'
  );
  for (const locale of ['en', 'cs', 'vi']) {
    const seo = readLocale(locale).rate?.seo as Record<string, string>;
    for (const n of [1, 2, 3, 4]) {
      assert.ok(seo?.[`knowsAbout${n}`], `${locale}.rate.seo.knowsAbout${n}`);
    }
  }
  const cs = readLocale('cs').rate?.seo as Record<string, string>;
  assert.notEqual(cs?.knowsAbout1, 'Consumer electronics reviews');
});

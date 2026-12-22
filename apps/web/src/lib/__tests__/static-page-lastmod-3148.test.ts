/**
 * DOS/Rate#3148: the home Organization contact point is not the security address, and the
 * six info and tool pages in the sitemap carry a stable content lastmod.
 */
import assert from 'node:assert/strict';
import { siteJsonLd } from '../seo';
import {
  STATIC_PAGE_LAST_MODIFIED,
  staticPageLastModified,
} from '../static-page-lastmod';
import { staticEntries } from '../../app/sitemap';

type Node = Record<string, unknown>;

// Organization.contactPoint.
for (const locale of ['vi', 'en', 'cs']) {
  const graph = (siteJsonLd(locale, 'Rate.vn') as { '@graph': Node[] })[
    '@graph'
  ];
  const org = graph.find((n) => n['@type'] === 'Organization');
  assert.ok(org, `${locale}: Organization node`);
  const contact = org.contactPoint as Node;
  assert.equal(contact['@type'], 'ContactPoint');
  assert.equal(contact.contactType, 'customer support');
  assert.equal(contact.url, 'https://rate.vn/contact-us');
  assert.equal(
    contact.email,
    'hi@rate.vn',
    `${locale}: general support email on contactPoint`
  );
  assert.doesNotMatch(
    JSON.stringify(graph),
    /security@/,
    `${locale}: no security@`
  );
}

// Fixed dates.
const PAGES = [
  '/inspect',
  '/developers',
  '/mcp',
  '/rewards',
  '/about-us',
  '/methodology',
  '/faq',
  '/privacy-policy',
  '/terms',
  '/contact-us',
];
assert.deepEqual(
  Object.keys(STATIC_PAGE_LAST_MODIFIED).sort(),
  [...PAGES].sort()
);
for (const path of PAGES) {
  const date = staticPageLastModified(path);
  assert.ok(date, `${path}: has a date`);
  assert.match(STATIC_PAGE_LAST_MODIFIED[path]!, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(date.getTime() <= Date.now(), `${path}: not in the future`);
}
assert.equal(staticPageLastModified('/smartphones'), undefined);
assert.equal(staticPageLastModified('__proto__'), undefined);
assert.equal(staticPageLastModified('constructor'), undefined);

// Sitemap entries: stable with and without catalog dates, and identical across calls.
const first = staticEntries(null);
const second = staticEntries(null);
for (const path of PAGES) {
  const entry = first.find((e) => new URL(e.url).pathname === path);
  assert.ok(entry, `${path}: listed`);
  assert.ok(entry.lastModified instanceof Date, `${path}: lastModified set`);
  assert.equal(
    (entry.lastModified as Date).toISOString(),
    `${STATIC_PAGE_LAST_MODIFIED[path]}T00:00:00.000Z`
  );
  const again = second.find((e) => e.url === entry.url);
  assert.equal(
    (again?.lastModified as Date).getTime(),
    (entry.lastModified as Date).getTime(),
    `${path}: stable across calls`
  );
}
// Catalog pages are untouched: no dates, no lastmod.
assert.equal(
  first.find((e) => new URL(e.url).pathname === '/')?.lastModified,
  undefined
);

console.log('✅ static page lastmod and organization contact suite passed');

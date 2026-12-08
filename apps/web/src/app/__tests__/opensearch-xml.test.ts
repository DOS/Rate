import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as opensearchRoute from '../opensearch.xml/route';

async function main(): Promise<void> {
  // 1. Export surface stays strictly Next.js route exports only
  assert.deepEqual(
    Object.keys(opensearchRoute).sort(),
    ['GET', 'OPTIONS', 'dynamic'],
    'opensearch.xml/route.ts must export only dynamic, GET, and OPTIONS'
  );
  assert.equal(opensearchRoute.dynamic, 'force-static');

  // 2. GET() returns 200 with OpenSearch XML headers, CORS headers, and valid XML
  const getRes = await opensearchRoute.GET();
  assert.equal(getRes.status, 200);
  assert.equal(
    getRes.headers.get('content-type'),
    'application/opensearchdescription+xml; charset=utf-8'
  );
  assert.equal(
    getRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(getRes.headers.get('access-control-allow-origin'), '*');
  assert.ok(
    getRes.headers.get('access-control-allow-methods')?.includes('GET'),
    'GET response must include Access-Control-Allow-Methods'
  );

  const xml = await getRes.text();
  assert.ok(
    xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'),
    'XML must start with UTF-8 XML declaration'
  );
  assert.ok(xml.endsWith('\n'), 'XML must end with a trailing newline');
  assert.equal(
    /[\u2013\u2014]/.test(xml),
    false,
    'XML must contain zero em-dashes or en-dashes'
  );

  const xmlnsMatch = /<OpenSearchDescription\s+xmlns="([^"]+)"/.exec(xml);
  assert.ok(xmlnsMatch, 'XML must declare OpenSearchDescription xmlns');
  const xmlnsUrl = new URL(xmlnsMatch[1]!);
  assert.equal(xmlnsUrl.hostname, 'a9.com');
  assert.equal(xmlnsUrl.pathname, '/-/spec/opensearch/1.1/');

  const shortNameMatch = /<ShortName>([^<]+)<\/ShortName>/.exec(xml);
  assert.equal(shortNameMatch?.[1], 'Rate.vn');

  const descriptionMatch = /<Description>([^<]+)<\/Description>/.exec(xml);
  assert.equal(
    descriptionMatch?.[1],
    'Search verified product reviews, prices, and ratings on Rate.vn'
  );

  assert.match(xml, /<InputEncoding>UTF-8<\/InputEncoding>/);
  assert.match(xml, /<OutputEncoding>UTF-8<\/OutputEncoding>/);

  const imageMatch =
    /<Image\s+width="16"\s+height="16"\s+type="image\/x-icon">([^<]+)<\/Image>/.exec(
      xml
    );
  assert.ok(imageMatch, 'XML must include 16x16 favicon Image element');
  const imageUrl = new URL(imageMatch[1]!);
  assert.equal(imageUrl.protocol, 'https:');
  assert.equal(imageUrl.hostname, 'rate.vn');
  assert.equal(imageUrl.pathname, '/favicon.ico');

  const urlTemplates = Array.from(
    xml.matchAll(/<Url\b[^>]*\btemplate="([^"]+)"[^>]*\/>/g)
  ).map((match) => ({
    tag: match[0],
    template: match[1]!,
  }));
  assert.equal(
    urlTemplates.length,
    2,
    'XML must define exactly two <Url> elements (search and self)'
  );

  const searchUrlEntry = urlTemplates.find((entry) =>
    /type="text\/html"/.test(entry.tag)
  );
  assert.ok(searchUrlEntry, 'XML must include text/html search <Url>');
  assert.match(searchUrlEntry.tag, /\bmethod="get"/);
  const parsedSearchUrl = new URL(
    searchUrlEntry.template.replace('{searchTerms}', 'iphone')
  );
  assert.equal(parsedSearchUrl.protocol, 'https:');
  assert.equal(parsedSearchUrl.hostname, 'rate.vn');
  assert.equal(parsedSearchUrl.pathname, '/inspect');
  assert.equal(parsedSearchUrl.searchParams.get('q'), 'iphone');
  assert.equal(
    searchUrlEntry.template.endsWith('/inspect?q={searchTerms}'),
    true
  );

  const selfUrlEntry = urlTemplates.find((entry) =>
    /type="application\/opensearchdescription\+xml"/.test(entry.tag)
  );
  assert.ok(selfUrlEntry, 'XML must include self-referencing <Url>');
  assert.match(selfUrlEntry.tag, /\brel="self"/);
  const parsedSelfUrl = new URL(selfUrlEntry.template);
  assert.equal(parsedSelfUrl.protocol, 'https:');
  assert.equal(parsedSelfUrl.hostname, 'rate.vn');
  assert.equal(parsedSelfUrl.pathname, '/opensearch.xml');

  // 3. OPTIONS() returns 204 with CORS headers and X-Content-Type-Options: nosniff
  const optionsRes = await opensearchRoute.OPTIONS();
  assert.equal(optionsRes.status, 204);
  assert.equal(optionsRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(optionsRes.headers.get('access-control-allow-origin'), '*');
  assert.ok(
    optionsRes.headers.get('access-control-allow-methods')?.includes('OPTIONS'),
    'OPTIONS response must include Access-Control-Allow-Methods'
  );

  // 4. [locale]/layout.tsx includes the OpenSearch discovery <link> in <head>
  const layoutPath = path.join(__dirname, '../[locale]/layout.tsx');
  const layoutSrc = fs.readFileSync(layoutPath, 'utf8');
  const headMatch = /<head>([\s\S]*?)<\/head>/.exec(layoutSrc);
  assert.ok(headMatch, '[locale]/layout.tsx must contain a <head> block');
  const headHtml = headMatch[1]!;
  const linkTags = Array.from(headHtml.matchAll(/<link\b[\s\S]*?\/>/g)).map(
    (m) => m[0]
  );
  const openSearchLink = linkTags.find(
    (tag) =>
      /\brel="search"/.test(tag) &&
      /\btype="application\/opensearchdescription\+xml"/.test(tag) &&
      /\bhref="\/opensearch\.xml"/.test(tag) &&
      /\btitle="Rate\.vn"/.test(tag)
  );
  assert.ok(
    openSearchLink,
    '[locale]/layout.tsx <head> must include <link rel="search" type="application/opensearchdescription+xml" href="/opensearch.xml" title="Rate.vn" />'
  );

  console.log('✅ opensearch-xml suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

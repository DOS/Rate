import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import ApiPlaygroundClient, {
  acceptExecutedPlaygroundResponseState,
  buildPlaygroundSnippets,
  createInitialPlaygroundResponseState,
  executePlaygroundRequest,
  findMatchingPlaygroundPreset,
  formatPlaygroundResponsePayload,
  resolvePlaygroundDownloadSlug,
  selectPresetPlaygroundResponseState,
  toPythonLiteral,
  type ApiPresetEndpoint,
} from '@/components/developers/ApiPlaygroundClient';
import { pickClientMessages } from '@/lib/client-messages';
import { formatNumber } from '@/lib/locale-format';
import { MCP_TOOL_DEFINITIONS } from '@/server/rate/mcp';

// The /developers API table and spec group cards read their access, cache
// and title text from the messages, so the Czech and Vietnamese pages are
// not left with English cells (DOS/Rate#1372).

const testDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(testDir, '../../..');
const page = fs.readFileSync(
  path.join(root, 'src/app/[locale]/developers/page.tsx'),
  'utf8'
);
const playgroundSrc = fs.readFileSync(
  path.join(root, 'src/components/developers/ApiPlaygroundClient.tsx'),
  'utf8'
);
const fullCatalogs = Object.fromEntries(
  (['vi', 'en'] as const).map((locale) => [
    locale,
    JSON.parse(
      fs.readFileSync(path.join(root, `locales/${locale}.json`), 'utf8')
    ) as Record<string, unknown>,
  ])
);
const messages = Object.fromEntries(
  (['vi', 'en'] as const).map((locale) => [
    locale,
    fullCatalogs[locale]!.developers as Record<string, unknown>,
  ])
);

// No access label, no-store note or group title is written in the page.
for (const english of [
  'Public (CORS)',
  'Opt-in consent required',
  'Bearer token (Supabase Auth)',
  '(queues rate.crawl_jobs)',
  '(database trigger)',
  'Cameras (PhoneArena split)',
  'Launch & availability',
]) {
  assert.ok(!page.includes(`'${english}`), `page still writes "${english}"`);
}
assert.doesNotMatch(page, /\btitle: '/, 'group titles come from messages');

const keys = [
  'authPublic',
  'authOptIn',
  'authBearer',
  'cacheNoStoreQueue',
  'cacheNoStoreRpc',
  'cacheNoStoreTrigger',
];
const groups = [
  'launch',
  'body',
  'display',
  'platform',
  'memory',
  'cameras',
  'audio',
  'connectivity',
  'battery',
  'misc',
];
for (const locale of ['vi', 'en']) {
  const dev = messages[locale]!;
  const titles = dev.groupTitles as Record<string, string>;
  for (const key of keys) {
    assert.equal(typeof dev[key], 'string', `${locale}.${key}`);
  }
  assert.deepEqual(Object.keys(titles).sort(), [...groups].sort(), locale);
  for (const value of [
    ...keys.map((key) => dev[key]),
    ...groups.map((group) => titles[group]),
  ]) {
    assert.ok(
      typeof value === 'string' && value.trim().length > 0,
      `${locale}: an empty label`
    );
  }
}
for (const group of groups) {
  assert.ok(page.includes(`key: '${group}'`), `${group} card exists`);
}
// The page renders them through t(), not a literal.
for (const key of keys) {
  assert.ok(page.includes(`t('${key}')`), `the page renders ${key}`);
}
assert.ok(page.includes('t(`groupTitles.${group.key}`)'), 'group titles');
assert.doesNotMatch(page, /\((?:Ultrawide|Telephoto)\)/, 'no English notes');
// The Czech and Vietnamese text differs from the English wherever words,
// not identifiers, carry the meaning.
for (const locale of ['vi']) {
  const dev = messages[locale]!;
  for (const key of ['authPublic', 'authOptIn', 'cacheNoStoreQueue']) {
    assert.notEqual(dev[key], messages.en![key], `${locale}.${key}`);
  }
  for (const group of groups) {
    assert.notEqual(
      (dev.groupTitles as Record<string, string>)[group],
      (messages.en!.groupTitles as Record<string, string>)[group],
      `${locale} group ${group}`
    );
  }
}

console.warn('  ✅ /developers table and group titles are localized (#1372)');

// ---------------------------------------------------------------------------
// DOS/Rate#1866: Rate Shopping MCP Server (/api/mcp), /.well-known/mcp.json &
// /llms.txt documentation parity across vi, en, cs (zero em-dash / en-dash).
// ---------------------------------------------------------------------------
const mcpToolKeys = [
  'search_verified_catalog',
  'get_22_store_offers_and_price_truth',
  'compare_devices_by_use_case',
  'audit_listing_url',
  'get_genuine_deals',
  'optimize_combo_cart',
  'calculate_effective_price',
  'get_chain_branches',
  'get_place_location_facets',
  'get_item_relations',
  'get_bank_type_facets',
  'search_verified_businesses',
  'get_business_profile',
  'get_merchant_trust_profile',
  'get_category_leaderboard',
  'get_reviewer_profile',
  'get_price_history_summary',
  'get_item_review_highlights',
  'verify_product_origin',
  'match_shopping_intent',
  'advise_buy_or_wait',
] as const;

const mcpFlatKeys = [
  'btnMcpDocs',
  'authPublicMcp',
  'cacheNoStoreMcp',
  'ep10Params',
  'ep20Params',
  'ep20Summary',
  'ep21Params',
  'ep21Summary',
  'ep22Params',
  'ep22Summary',
  'ep23Params',
  'ep23Summary',
  'ep24Params',
  'ep24Summary',
  'ep25Params',
  'ep25Summary',
  'ep26Params',
  'ep26Summary',
  'ep27Params',
  'ep27Summary',
  'ep28Params',
  'ep28Summary',
  'pgCopyShareLinkBtn',
  'pgCopyShareLinkDone',
  'pgPreset14Title',
  'pgPreset14Desc',
  'pgPreset15Title',
  'pgPreset15Desc',
  'pgPreset16Title',
  'pgPreset16Desc',
  'pgPreset17Title',
  'pgPreset17Desc',
  'pgPreset18Title',
  'pgPreset18Desc',
  'pgPreset19Title',
  'pgPreset19Desc',
  'pgPreset20Title',
  'pgPreset20Desc',
  'pgPreset21Title',
  'pgPreset21Desc',
  'pgPreset22Title',
  'pgPreset22Desc',
  'pgPreset23Title',
  'pgPreset23Desc',
  'pgPreset24Title',
  'pgPreset24Desc',
  'pgPreset25Title',
  'pgPreset25Desc',
  'pgPreset26Title',
  'pgPreset26Desc',
  'pgPreset27Title',
  'pgPreset27Desc',
  'pgPreset28Title',
  'pgPreset28Desc',
  'pgPreset29Title',
  'pgPreset29Desc',
  'pgPreset30Title',
  'pgPreset30Desc',
  'pgPreset31Title',
  'pgPreset31Desc',
  'pgCopyMarkdownBtn',
  'pgCopyMarkdownDone',
  'pgDownloadMarkdownBtn',
  'mcpBadge',
  'mcpTitle',
  'mcpSubtitle',
  'mcpBtnLlmsTxt',
  'mcpBtnWellKnown',
  'mcpGuardNote',
  'mcpToolsHeading',
  'mcpReadOnlyBadge',
  'mcpConfigHeading',
  'mcpClientConfigLabel',
  'mcpCurlConfigLabel',
] as const;

const canonicalMcpToolNames = MCP_TOOL_DEFINITIONS.map((t) => t.name);
assert.deepEqual(
  [...mcpToolKeys],
  canonicalMcpToolNames,
  'developers-copy.test.ts mcpToolKeys must match MCP_TOOL_DEFINITIONS 1-to-1 in order'
);
const pageMcpToolKeysMatch = page.match(
  /const MCP_TOOL_KEYS = \[([\s\S]*?)\] as const;/
);
assert.ok(
  pageMcpToolKeysMatch,
  'developers/page.tsx must define const MCP_TOOL_KEYS = [...] as const;'
);
const pageMcpToolKeys = [
  ...pageMcpToolKeysMatch[1]!.matchAll(/'([a-z0-9_]+)'/g),
].map((m) => m[1]);
assert.deepEqual(
  pageMcpToolKeys,
  canonicalMcpToolNames,
  'developers/page.tsx MCP_TOOL_KEYS must match MCP_TOOL_DEFINITIONS.map((t) => t.name) 1-to-1'
);

const enDevTopKeys = Object.keys(messages.en!).sort();
for (const locale of ['vi', 'en'] as const) {
  const dev = messages[locale]!;
  assert.deepEqual(
    Object.keys(dev).sort(),
    enDevTopKeys,
    `${locale}.developers top-level key parity`
  );
  assert.ok(
    String(dev.mcpToolsHeading ?? '').startsWith('21 '),
    `${locale}.developers.mcpToolsHeading must advertise 21 tools`
  );
  assert.ok(
    String(dev.ep20Summary ?? '').includes('21 '),
    `${locale}.developers.ep20Summary must mention 21 tools`
  );
  assert.ok(
    String(dev.ep20Summary ?? '').includes('9 '),
    `${locale}.developers.ep20Summary must mention 9 dynamic resource templates`
  );
  const commercialFreePoint1 = String(dev.commercialFreePoint1 ?? '');
  assert.ok(
    commercialFreePoint1.includes('21 '),
    `${locale}.developers.commercialFreePoint1 must mention 21 tools`
  );
  assert.equal(
    /\b18\b/.test(commercialFreePoint1),
    false,
    `${locale}.developers.commercialFreePoint1 must not mention stale 18 tools`
  );
  for (const expected of [
    'POST https://mcp.rate.vn',
    'POST /api/mcp',
    'GET https://api.rate.vn/v1/*',
    '/api/v1/rate/*',
  ] as const) {
    assert.ok(
      commercialFreePoint1.includes(expected),
      `${locale}.developers.commercialFreePoint1 must include "${expected}"`
    );
  }
  for (const localeParamKey of [
    'ep1Params',
    'ep2Params',
    'ep3Params',
    'ep4Params',
    'ep5Params',
    'ep6Params',
    'ep10Params',
    'ep11Params',
    'ep15Params',
    'ep17Params',
    'ep18Params',
    'ep23Params',
    'ep24Params',
    'ep25Params',
    'ep26Params',
  ] as const) {
    const val = String(dev[localeParamKey] ?? '');
    assert.ok(
      val.includes('locale'),
      `${locale}.developers.${localeParamKey} must document locale parameter`
    );
    assert.equal(
      /[\u2013\u2014]/.test(val),
      false,
      `${locale}.developers.${localeParamKey} must contain zero em-dashes or en-dashes`
    );
  }
  assert.ok(
    String(dev.ep24Params ?? '').includes('combo') &&
      String(dev.ep24Params ?? '').includes('items'),
    `${locale}.developers.ep24Params must document combo and items`
  );
  for (const k of mcpFlatKeys) {
    const val = dev[k];
    assert.ok(
      typeof val === 'string' && val.trim().length > 0,
      `${locale}.developers.${k} must be a non-empty string`
    );
    assert.equal(
      /[\u2013\u2014]/.test(val),
      false,
      `${locale}.developers.${k} must contain zero em-dashes or en-dashes`
    );
  }
  const mcpTools = dev.mcpTools as Record<string, string>;
  assert.ok(
    mcpTools && typeof mcpTools === 'object',
    `${locale}.developers.mcpTools must exist`
  );
  assert.deepEqual(
    Object.keys(mcpTools).sort(),
    [...mcpToolKeys].sort(),
    `${locale}.developers.mcpTools key parity`
  );
  for (const toolKey of mcpToolKeys) {
    const desc = mcpTools[toolKey];
    assert.ok(
      typeof desc === 'string' && desc.trim().length > 0,
      `${locale}.developers.mcpTools.${toolKey} must be non-empty`
    );
    assert.equal(
      /[\u2013\u2014]/.test(desc),
      false,
      `${locale}.developers.mcpTools.${toolKey} must contain zero em-dashes or en-dashes`
    );
  }
}

for (const locale of ['vi'] as const) {
  const dev = messages[locale]!;
  for (const proseKey of [
    'authPublicMcp',
    'ep20Summary',
    'ep21Summary',
    'ep22Summary',
    'ep23Summary',
    'ep24Summary',
    'ep25Summary',
    'ep26Summary',
    'ep27Summary',
    'ep28Summary',
    'pgCopyShareLinkBtn',
    'pgCopyShareLinkDone',
    'pgPreset14Title',
    'pgPreset14Desc',
    'pgPreset15Title',
    'pgPreset15Desc',
    'pgPreset16Title',
    'pgPreset16Desc',
    'pgPreset17Title',
    'pgPreset17Desc',
    'pgPreset18Title',
    'pgPreset18Desc',
    'pgPreset19Title',
    'pgPreset19Desc',
    'pgPreset20Title',
    'pgPreset20Desc',
    'pgPreset21Title',
    'pgPreset21Desc',
    'pgPreset22Title',
    'pgPreset22Desc',
    'pgPreset23Title',
    'pgPreset23Desc',
    'pgPreset24Title',
    'pgPreset24Desc',
    'pgPreset25Title',
    'pgPreset25Desc',
    'pgPreset26Title',
    'pgPreset26Desc',
    'pgPreset27Title',
    'pgPreset27Desc',
    'pgPreset28Title',
    'pgPreset28Desc',
    'pgPreset29Title',
    'pgPreset29Desc',
    'pgPreset30Title',
    'pgPreset30Desc',
    'pgPreset31Title',
    'pgPreset31Desc',
    'pgCopyMarkdownBtn',
    'pgCopyMarkdownDone',
    'pgDownloadMarkdownBtn',
    'commercialFreePoint1',
    'mcpTitle',
    'mcpSubtitle',
    'mcpGuardNote',
    'mcpReadOnlyBadge',
  ] as const) {
    assert.notEqual(
      dev[proseKey],
      messages.en![proseKey],
      `${locale}.developers.${proseKey} must be localized`
    );
  }
  for (const toolKey of mcpToolKeys) {
    assert.notEqual(
      (dev.mcpTools as Record<string, string>)[toolKey],
      (messages.en!.mcpTools as Record<string, string>)[toolKey],
      `${locale}.developers.mcpTools.${toolKey} must be localized`
    );
  }
}

// DOS/Rate#6200: pgPreset28Desc documents canonical /merchants/directory query params.
for (const locale of ['vi', 'en'] as const) {
  const desc = String(messages[locale]!.pgPreset28Desc);
  assert.ok(
    desc.includes(
      '(q, platform, official, risk, seeding, sort, offset, limit)'
    ),
    `${locale}.developers.pgPreset28Desc must list canonical params (q, platform, official, risk, seeding, sort, offset, limit): ${desc}`
  );
  assert.equal(
    desc.includes('officialOnly'),
    false,
    `${locale}.developers.pgPreset28Desc must use canonical official instead of officialOnly alias`
  );
}

// DOS/Rate#6391: pgPreset29 documents zero-PII rate://origin/{code} MCP resource read with 5-star ratings.
for (const locale of ['vi', 'en'] as const) {
  const title = String(messages[locale]!.pgPreset29Title);
  const desc = String(messages[locale]!.pgPreset29Desc);
  assert.ok(
    desc.includes('rate://origin/{code}'),
    `${locale}.developers.pgPreset29Desc must reference rate://origin/{code}`
  );
  assert.ok(
    desc.includes('resources/read'),
    `${locale}.developers.pgPreset29Desc must reference resources/read`
  );
  assert.match(
    desc,
    /zero-pii/i,
    `${locale}.developers.pgPreset29Desc must include zero-PII disclaimer`
  );
  assert.match(
    desc,
    /5-star|5 sao/i,
    `${locale}.developers.pgPreset29Desc must note 5-star ratings`
  );
  assert.equal(
    /\/10\b|thang 10|10 scale/i.test(`${title} ${desc}`),
    false,
    `${locale}.developers.pgPreset29 must not reference 10-point scores`
  );
  assert.equal(
    /[\u2013\u2014]/.test(`${title} ${desc}`),
    false,
    `${locale}.developers.pgPreset29 must contain zero em/en-dashes`
  );
}
assert.ok(
  playgroundSrc.includes("id: 'mcp-origin-read'") &&
    playgroundSrc.includes("uri: 'rate://origin/8934563138165'") &&
    playgroundSrc.includes("title: t('pgPreset29Title')") &&
    playgroundSrc.includes("description: t('pgPreset29Desc')"),
  'ApiPlaygroundClient.tsx must declare runnable mcp-origin-read preset for rate://origin/{code}'
);

// DOS/Rate#6404: pgPreset30 documents zero-PII verify_product_origin MCP tools/call preset with 5-star ratings.
for (const locale of ['vi', 'en'] as const) {
  const title = String(messages[locale]!.pgPreset30Title);
  const desc = String(messages[locale]!.pgPreset30Desc);
  assert.ok(
    desc.includes('verify_product_origin'),
    `${locale}.developers.pgPreset30Desc must reference verify_product_origin`
  );
  assert.ok(
    desc.includes('tools/call'),
    `${locale}.developers.pgPreset30Desc must reference tools/call`
  );
  assert.match(
    desc,
    /zero-pii/i,
    `${locale}.developers.pgPreset30Desc must include zero-PII disclaimer`
  );
  assert.match(
    desc,
    /5-star|5 sao/i,
    `${locale}.developers.pgPreset30Desc must note 5-star ratings`
  );
  assert.equal(
    /\/10\b|thang 10|10 scale/i.test(`${title} ${desc}`),
    false,
    `${locale}.developers.pgPreset30 must not reference 10-point scores`
  );
  assert.equal(
    /[\u2013\u2014]/.test(`${title} ${desc}`),
    false,
    `${locale}.developers.pgPreset30 must contain zero em/en-dashes`
  );
}
assert.ok(
  playgroundSrc.includes("id: 'mcp-origin-verify'") &&
    playgroundSrc.includes("method: 'tools/call'") &&
    playgroundSrc.includes("name: 'verify_product_origin'") &&
    playgroundSrc.includes("title: t('pgPreset30Title')") &&
    playgroundSrc.includes("description: t('pgPreset30Desc')"),
  'ApiPlaygroundClient.tsx must declare runnable mcp-origin-verify preset for verify_product_origin'
);

// DOS/Rate#7135: pgPreset31 documents ai-digest format=shorts JSON pack with 5-star ratings and Rate links.
for (const locale of ['vi', 'en'] as const) {
  const title = String(messages[locale]!.pgPreset31Title);
  const desc = String(messages[locale]!.pgPreset31Desc);
  assert.ok(
    desc.includes('format=shorts'),
    `${locale}.developers.pgPreset31Desc must reference format=shorts`
  );
  assert.match(
    desc,
    /5-star|5 sao/i,
    `${locale}.developers.pgPreset31Desc must note 5-star ratings`
  );
  assert.ok(
    desc.includes('Rate'),
    `${locale}.developers.pgPreset31Desc must reference Rate brand`
  );
  assert.equal(
    /\/10\b|thang 10|10 scale/i.test(`${title} ${desc}`),
    false,
    `${locale}.developers.pgPreset31 must not reference 10-point scores`
  );
  assert.equal(
    /[\u2013\u2014]/.test(`${title} ${desc}`),
    false,
    `${locale}.developers.pgPreset31 must contain zero em/en-dashes`
  );
}
assert.ok(
  playgroundSrc.includes("id: 'ai-digest-shorts'") &&
    playgroundSrc.includes(
      "path: '/api/v1/rate/ai-digest?format=shorts&limit=3&locale=vi'"
    ) &&
    playgroundSrc.includes("title: t('pgPreset31Title')") &&
    playgroundSrc.includes("description: t('pgPreset31Desc')"),
  'ApiPlaygroundClient.tsx must declare runnable ai-digest-shorts preset'
);

// DOS/Rate#2080: developers.ep22Summary and MCP tool copy stay category-agnostic.
const staleDevelopersCopyRe =
  /5 categories|5 tech categories|5 ngành hàng|5 kategoriích|5 technologických kategoriích|mẫu máy/i;
for (const locale of ['vi', 'en'] as const) {
  const dev = messages[locale]!;
  const mcpTools = dev.mcpTools as Record<string, string>;
  for (const [label, value] of [
    ['ep22Summary', dev.ep22Summary as string],
    ['mcpTools.search_verified_catalog', mcpTools.search_verified_catalog!],
    [
      'mcpTools.compare_devices_by_use_case',
      mcpTools.compare_devices_by_use_case!,
    ],
  ] as const) {
    assert.doesNotMatch(
      value,
      staleDevelopersCopyRe,
      `${locale}.developers.${label} must not contain stale 5-category or device copy: ${value}`
    );
  }
}

assert.equal(
  /[\u2013\u2014]/.test(page),
  false,
  'developers/page.tsx must contain zero em-dashes or en-dashes'
);
for (const expectedPageToken of [
  "'/api/mcp'",
  "'/.well-known/mcp.json'",
  "'/llms.txt'",
  "'/api/v1/rate/combo-cart'",
  "'/api/v1/rate/item-size/[slug]'",
  "'/api/v1/rate/chains/[slug]/branches'",
  "t('ep26Params')",
  "t('ep26Summary')",
  "'/api/v1/rate/businesses'",
  "t('ep27Params')",
  "t('ep27Summary')",
  "'/api/v1/rate/businesses/[slug]'",
  "t('ep28Params')",
  "t('ep28Summary')",
  '<IntentLink href="/compare">',
  "'/api/v1/rate/og'",
  't(`mcpTools.${toolKey}`)',
  'https://mcp.rate.vn',
  'https://api.rate.vn/v1',
  'https://rate.vn/mcp',
  'https://rate.vn/api/mcp',
  'https://rate.vn/api/v1/rate',
  'mcp-remote',
  'Accept: application/json, text/event-stream',
  'data-slot="link"',
  'py-[48px]!',
  ...mcpToolKeys.map((k) => `'${k}'`),
]) {
  assert.ok(
    page.includes(expectedPageToken),
    `developers/page.tsx must include ${expectedPageToken}`
  );
}
const legacyBootstrapPatterns: Array<[string, RegExp]> = [
  ['btn-*', /\bbtn-/],
  ['form-control', /\bform-control\b/],
  ['form-select', /\bform-select\b/],
  ['input-group', /\binput-group\b/],
  ['card-header', /\bcard-header\b/],
  ['card-body', /\bcard-body\b/],
  ['rounded-pill', /\brounded-pill\b/],
  ['badge bg-*', /\bbadge\s+bg-/],
  ['d-flex / d-inline-flex', /\bd-(?:inline-)?flex\b/],
  [
    'Bootstrap grid row / col-*',
    /(?<![-:a-zA-Z0-9_])(?:row|col-(?:lg|md|sm|xl|xxl|\d+))(?![-:a-zA-Z0-9_])/,
  ],
];
for (const [label, src] of [
  ['developers/page.tsx', page],
  ['ApiPlaygroundClient.tsx', playgroundSrc],
] as const) {
  for (const [patternName, re] of legacyBootstrapPatterns) {
    assert.doesNotMatch(
      src,
      re,
      `${label} must not contain legacy Bootstrap class (${patternName})`
    );
  }
}

console.warn(
  '  ✅ /developers MCP & /llms.txt localization parity passed (#1866)'
);

// ---------------------------------------------------------------------------
// DOS/Rate#1747: Runnable POST snippets, non-JSON HTTP status preservation,
// preset state synchronization, decorative icon a11y, th scope & telemetry formatting.
// ---------------------------------------------------------------------------

function stripDoubleQuotedStrings(code: string): string {
  return code.replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function assertValidAsyncFetchSyntax(snippet: string, label: string): void {
  assert.doesNotThrow(() => {
    new vm.Script(`(async () => {\n${snippet}\n});`);
  }, `fetchSnippet must parse cleanly (${label})`);
}

async function executeFetchSnippetBody(snippet: string): Promise<unknown> {
  let capturedBody: unknown = undefined;
  const context = vm.createContext({
    JSON,
    fetch: async (_url: string, init?: { body?: unknown }) => {
      capturedBody = init?.body;
      return {
        json: async () => ({}),
      };
    },
  });
  const runner = vm.runInContext(
    `(async () => {\n${snippet}\n})`,
    context
  ) as () => Promise<void>;
  await runner();
  return capturedBody;
}

const HTML_ENTITY_MAP: Record<string, string> = {
  '&quot;': '"',
  '&#x27;': "'",
  '&#39;': "'",
  '&apos;': "'",
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
};

function decodeHtmlEntities(html: string): string {
  return html.replace(
    /&(?:quot|#x27|#39|apos|lt|gt|amp);/g,
    (entity) => HTML_ENTITY_MAP[entity] ?? entity
  );
}

function stripMarkupTags(s: string): string {
  let out = '';
  let inTag = false;
  for (const ch of s) {
    if (ch === '<') {
      if (!inTag) {
        out += ' ';
      }
      inTag = true;
    } else if (ch === '>') {
      if (inTag) {
        inTag = false;
        out += ' ';
      } else {
        out += ch;
      }
    } else if (!inTag) {
      out += ch;
    }
  }
  return out;
}

function getPressedButtonLabelsInGroup(
  html: string,
  groupSuffix: 'presets' | 'code'
): string[] {
  const groupRe = new RegExp(
    `<div\\b[^>]*\\brole="group"[^>]*\\baria-labelledby="[^"]*-${groupSuffix}"[^>]*>([\\s\\S]*?)<\\/div>`
  );
  const groupMatch = html.match(groupRe);
  assert.ok(groupMatch, `expected role="group" for *-${groupSuffix}`);
  const groupInner = groupMatch[1]!;
  const buttons = [
    ...groupInner.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g),
  ];
  assert.ok(buttons.length > 0, `expected buttons in ${groupSuffix} group`);

  const pressedLabels: string[] = [];
  for (const [, attrs, innerHtml] of buttons) {
    if (/\baria-pressed="true"/.test(attrs!)) {
      const text = decodeHtmlEntities(stripMarkupTags(innerHtml!))
        .replace(/\s+/g, ' ')
        .trim();
      pressedLabels.push(text);
    }
  }
  return pressedLabels;
}

// 1. toPythonLiteral & buildPlaygroundSnippets (extension-ingest booleans/nulls,
//    string-literal spaces, and mid-edit non-JSON safety).
const extensionIngestBody = JSON.stringify(
  {
    url: 'https://cellphones.com.vn/iphone-16-pro-max.html?utm_source=extension_test&officialOnly=true&cursor=null',
    platform: 'cellphones',
    title: 'iPhone 16 Pro Max  256GB   Chính hãng VN/A',
    selectedVariant: "256GB  Titan   Tự Nhiên ('VN/A')",
    price: 30990000,
    originalPrice: 34990000,
    userConsentOptIn: true,
    isSponsored: false,
    couponCode: null,
    tags: [true, false, null, 'keep  double   spaces'],
  },
  null,
  2
);

const postSnippets = buildPlaygroundSnippets({
  method: 'POST',
  customPath: '/api/v1/rate/extension/ingest',
  requestBody: extensionIngestBody,
});

assert.ok(
  postSnippets.pythonSnippet.includes('"userConsentOptIn": True,') &&
    postSnippets.pythonSnippet.includes('"isSponsored": False,') &&
    postSnippets.pythonSnippet.includes('"couponCode": None,'),
  'pythonSnippet converts JSON true/false/null to Python True/False/None'
);
assert.ok(
  postSnippets.pythonSnippet.includes('officialOnly=true&cursor=null'),
  'pythonSnippet preserves lowercase true/null inside URL string literals'
);
assert.doesNotMatch(
  stripDoubleQuotedStrings(postSnippets.pythonSnippet),
  /\b(?:true|false|null)\b/,
  'pythonSnippet must not emit bare JSON true/false/null tokens outside strings'
);
assert.equal(
  toPythonLiteral({
    lineBreak: 'line1\nline2\t"quoted"\\slash\u0000',
    negZero: -0,
    emptyArr: [],
    emptyObj: {},
  }),
  '{\n    "lineBreak": "line1\\nline2\\t\\"quoted\\"\\\\slash\\u0000",\n    "negZero": -0.0,\n    "emptyArr": [],\n    "emptyObj": {},\n}'
);

// curlSnippet uses --data-raw, preserves spaces inside string values, and escapes single quotes.
assert.ok(
  postSnippets.curlSnippet.includes("--data-raw '"),
  'curlSnippet uses --data-raw so leading @ payloads stay literal'
);
assert.equal(
  postSnippets.curlSnippet.includes(" -d '"),
  false,
  'curlSnippet must not use -d'
);
assert.ok(
  postSnippets.curlSnippet.includes(
    '"title":"iPhone 16 Pro Max  256GB   Chính hãng VN/A"'
  ),
  'curlSnippet preserves consecutive spaces inside JSON string values'
);
assert.ok(
  postSnippets.curlSnippet.includes("256GB  Titan   Tự Nhiên ('\\''VN/A'\\'')"),
  'curlSnippet escapes single quotes for POSIX single-quoted --data-raw flag'
);

for (const atPayload of ['@/etc/passwd', '@-']) {
  const atSnippets = buildPlaygroundSnippets({
    method: 'POST',
    customPath: '/api/v1/rate/extension/ingest',
    requestBody: atPayload,
  });
  assert.ok(
    atSnippets.curlSnippet.includes(`--data-raw '${atPayload}'`),
    `curlSnippet sends ${atPayload} literally via --data-raw`
  );
  assert.equal(
    atSnippets.curlSnippet.includes(' -d '),
    false,
    `curlSnippet never passes ${atPayload} to -d`
  );
}

// Exact >53-bit JSON integer preservation (e.g. 9007199254740993).
const unsafeIntJson = '  {"id":9007199254740993,"neg":-9007199254740993}  ';
const unsafeIntSnippets = buildPlaygroundSnippets({
  method: 'POST',
  customPath: '/api/v1/rate/extension/ingest',
  requestBody: unsafeIntJson,
});
assert.ok(
  unsafeIntSnippets.curlSnippet.includes(
    '--data-raw \'{"id":9007199254740993,"neg":-9007199254740993}\''
  ),
  'curlSnippet preserves exact >53-bit integer digits in trimmed raw JSON'
);
assert.equal(
  unsafeIntSnippets.curlSnippet.includes('9007199254740992'),
  false,
  'curlSnippet must not round 9007199254740993 to 9007199254740992'
);
assert.ok(
  unsafeIntSnippets.pythonSnippet.includes(
    '"Content-Type": "application/json"'
  ) &&
    unsafeIntSnippets.pythonSnippet.includes(
      'data="{\\"id\\":9007199254740993,\\"neg\\":-9007199254740993}".encode("utf-8")'
    ),
  'pythonSnippet preserves exact >53-bit integer digits via UTF-8 data payload'
);
assert.equal(
  unsafeIntSnippets.pythonSnippet.includes('9007199254740992'),
  false,
  'pythonSnippet must not round 9007199254740993 to 9007199254740992'
);
assertValidAsyncFetchSyntax(
  unsafeIntSnippets.fetchSnippet,
  'unsafe >53-bit int'
);
assert.equal(
  unsafeIntSnippets.fetchSnippet.includes('9007199254740992'),
  false,
  'fetchSnippet must not round 9007199254740993 to 9007199254740992'
);

// Top-level JSON null sends an explicit JSON body in Python requests.post.
const topNullSnippets = buildPlaygroundSnippets({
  method: 'POST',
  customPath: '/api/v1/rate/extension/ingest',
  requestBody: '  null  ',
});
assert.ok(
  topNullSnippets.curlSnippet.includes("--data-raw 'null'"),
  'top-level null curlSnippet sends literal null'
);
assert.ok(
  topNullSnippets.pythonSnippet.includes(
    '"Content-Type": "application/json"'
  ) && topNullSnippets.pythonSnippet.includes('data=b"null"'),
  'top-level null pythonSnippet sends explicit data=b"null" with Content-Type header'
);
assert.equal(
  topNullSnippets.pythonSnippet.includes('json=None'),
  false,
  'top-level null pythonSnippet must not emit json=None'
);
assertValidAsyncFetchSyntax(topNullSnippets.fetchSnippet, 'top-level null');

// Deeply nested JSON (2,000 nested arrays) and oversized pretty-print stay O(n) bounded.
const deepNestedBody = `${'['.repeat(2_000)}1${']'.repeat(2_000)}`;
const deepNestedSnippets = buildPlaygroundSnippets({
  method: 'POST',
  customPath: '/api/v1/rate/extension/ingest',
  requestBody: deepNestedBody,
});
assert.ok(
  deepNestedSnippets.curlSnippet.length < 10_000 &&
    deepNestedSnippets.fetchSnippet.length < 10_000 &&
    deepNestedSnippets.pythonSnippet.length < 10_000,
  '2,000 nested one-element arrays remain O(n) bounded across all snippets'
);
assert.ok(
  deepNestedSnippets.pythonSnippet.includes(
    '"Content-Type": "application/json"'
  ) && deepNestedSnippets.pythonSnippet.includes('.encode("utf-8")'),
  'deeply nested JSON falls back to escaped UTF-8 raw body in pythonSnippet'
);
assertValidAsyncFetchSyntax(
  deepNestedSnippets.fetchSnippet,
  'deep 2000-level array'
);

const shallowBoundaryBody = `${'['.repeat(12)}1${']'.repeat(12)}`;
const shallowBoundarySnippets = buildPlaygroundSnippets({
  method: 'POST',
  customPath: '/api/v1/rate/extension/ingest',
  requestBody: shallowBoundaryBody,
});
assert.ok(
  shallowBoundarySnippets.pythonSnippet.includes('json=['),
  'nesting depth 12 within bounds continues using structured Python literal'
);

const wideArrayBody = JSON.stringify(
  Array.from({ length: 1_500 }, (_, idx) => idx)
);
const wideArraySnippets = buildPlaygroundSnippets({
  method: 'POST',
  customPath: '/api/v1/rate/extension/ingest',
  requestBody: wideArrayBody,
});
assert.ok(
  wideArraySnippets.fetchSnippet.length < 10_000 &&
    wideArraySnippets.pythonSnippet.length < 10_000 &&
    wideArraySnippets.pythonSnippet.includes('.encode("utf-8")'),
  'JSON whose pretty-printed expansion exceeds 8192 chars falls back to bounded raw body'
);

assertValidAsyncFetchSyntax(postSnippets.fetchSnippet, 'valid POST JSON');
assertValidAsyncFetchSyntax(
  buildPlaygroundSnippets({
    method: 'GET',
    customPath: '/api/v1/rate/products?limit=3&sort=rating_desc',
    requestBody: '',
  }).fetchSnippet,
  'GET request'
);
assertValidAsyncFetchSyntax(
  buildPlaygroundSnippets({
    method: 'POST',
    customPath: '/api/v1/rate/extension/ingest',
    requestBody: '   ',
  }).fetchSnippet,
  'blank POST body'
);
assertValidAsyncFetchSyntax(
  buildPlaygroundSnippets({
    method: 'POST',
    customPath: '/api/v1/rate/extension/ingest',
    requestBody: '{"__proto__":{"polluted":true},"lineSep":"\u2028\u2029"}',
  }).fetchSnippet,
  '__proto__ and line separators'
);

// Mid-edit non-JSON payloads keep fetchSnippet & pythonSnippet valid and preserve spaces.
for (const brokenBody of [
  '{"userConsentOptIn": tru',
  '{"title": "iPhone  16   Pro',
  'raw line 1\nraw   line 2 "quote" \'single\' \\backslash `${1 + 1}`',
]) {
  const midEdit = buildPlaygroundSnippets({
    method: 'POST',
    customPath: '/api/v1/rate/extension/ingest',
    requestBody: brokenBody,
  });
  assertValidAsyncFetchSyntax(midEdit.fetchSnippet, `mid-edit: ${brokenBody}`);
  assert.ok(
    midEdit.pythonSnippet.includes('data="') &&
      midEdit.pythonSnippet.includes('.encode("utf-8")'),
    'non-JSON POST body falls back to UTF-8 encoded Python string data=...'
  );
  assert.doesNotMatch(
    stripDoubleQuotedStrings(midEdit.pythonSnippet),
    /\b(?:true|false|null|tru)\b/,
    'non-JSON pythonSnippet has no unquoted broken tokens outside string literal'
  );
}
assert.ok(
  buildPlaygroundSnippets({
    method: 'POST',
    customPath: '/api/v1/rate/extension/ingest',
    requestBody: '{"title": "iPhone  16   Pro',
  }).curlSnippet.includes('iPhone  16   Pro'),
  'mid-edit curlSnippet does not collapse inner spaces'
);

// 2. Preset matching and download filename slug synchronization.
const samplePresets: ApiPresetEndpoint[] = [
  {
    id: 'list-products',
    method: 'GET',
    title: 'List products',
    path: '/api/v1/rate/products?limit=3&sort=rating_desc',
    description: 'Desc 1',
  },
  {
    id: 'extension-ingest',
    method: 'POST',
    title: 'Extension ingest',
    path: '/api/v1/rate/extension/ingest',
    description: 'Desc 8',
  },
  {
    id: 'platform-stats',
    method: 'GET',
    title: 'Platform stats',
    path: '/api/v1/rate/stats',
    description: 'Desc 11',
  },
];

assert.equal(
  findMatchingPlaygroundPreset(
    samplePresets,
    'GET',
    '  /api/v1/rate/products?limit=3&sort=rating_desc  '
  )?.id,
  'list-products'
);
assert.equal(
  findMatchingPlaygroundPreset(
    samplePresets,
    'POST',
    '/api/v1/rate/products?limit=3&sort=rating_desc'
  ),
  null,
  'changing method from GET to POST clears GET preset match'
);
assert.equal(
  findMatchingPlaygroundPreset(
    samplePresets,
    'GET',
    '/api/v1/rate/products?limit=10'
  ),
  null,
  'editing query string clears preset match'
);
assert.equal(
  findMatchingPlaygroundPreset(
    samplePresets,
    'POST',
    '/api/v1/rate/extension/ingest'
  )?.id,
  'extension-ingest'
);

assert.equal(
  resolvePlaygroundDownloadSlug(
    samplePresets[0],
    '/api/v1/rate/products?limit=3&sort=rating_desc'
  ),
  'list-products'
);
assert.equal(
  resolvePlaygroundDownloadSlug(
    null,
    '/api/v1/rate/merchants/directory?limit=5'
  ),
  'merchants-directory-limit-5'
);
assert.equal(
  resolvePlaygroundDownloadSlug(null, '/api/reviews/123/vote'),
  'reviews-123-vote'
);
assert.equal(resolvePlaygroundDownloadSlug(null, '/api/v1/rate/'), 'endpoint');

// responseDownloadSlug stays tied to the accepted response when customPath is edited without Run.
const initialResponseState = createInitialPlaygroundResponseState(
  samplePresets,
  'GET',
  '/api/v1/rate/products?limit=3&sort=rating_desc'
);
assert.equal(initialResponseState.responseDownloadSlug, 'list-products');
assert.equal(initialResponseState.responseJson, null);

const executedProductsState = acceptExecutedPlaygroundResponseState(
  samplePresets,
  'GET',
  '/api/v1/rate/products?limit=3&sort=rating_desc',
  {
    statusCode: 200,
    latencyMs: 24,
    responseJson: '{"items":[1,2,3]}',
  }
);
assert.equal(executedProductsState.responseDownloadSlug, 'list-products');
// Editing customPath to /api/v1/rate/stats updates live preset matching without mutating the held responseDownloadSlug.
assert.equal(
  findMatchingPlaygroundPreset(samplePresets, 'GET', '/api/v1/rate/stats')?.id,
  'platform-stats'
);
assert.equal(
  executedProductsState.responseDownloadSlug,
  'list-products',
  'held responseDownloadSlug remains list-products until /api/v1/rate/stats is actually run'
);

const executedCustomState = acceptExecutedPlaygroundResponseState(
  samplePresets,
  'GET',
  '/api/v1/rate/merchants/directory?limit=5',
  {
    statusCode: 200,
    latencyMs: 18,
    responseJson: '{"merchants":[]}',
  }
);
assert.equal(
  executedCustomState.responseDownloadSlug,
  'merchants-directory-limit-5'
);

const selectedPresetState = selectPresetPlaygroundResponseState(
  samplePresets[2]!
);
assert.equal(selectedPresetState.responseDownloadSlug, 'platform-stats');
assert.equal(selectedPresetState.responseJson, null);
assert.match(
  playgroundSrc,
  /a\.download = isMarkdown\s*\?\s*`rate-api-\$\{responseDownloadSlug\}\.md`\s*:\s*`rate-api-\$\{responseDownloadSlug\}\.json`;/,
  'handleDownloadResponseJson names the file after responseDownloadSlug'
);

// 3. SSR render verification of ApiPlaygroundClient across vi, en, cs.
const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

for (const locale of ['vi', 'en'] as const) {
  const clientScoped = {
    ...pickClientMessages(fullCatalogs[locale]!),
    developers: messages[locale]!,
  };
  const expectedPreset1Label = `GET ${String(messages[locale]!.pgPreset1Title)}`
    .replace(/\s+/g, ' ')
    .trim();
  const expectedPreset8Label =
    `POST ${String(messages[locale]!.pgPreset8Title)}`
      .replace(/\s+/g, ' ')
      .trim();

  // Default state: preset 1 pill pressed, cURL snippet mode pressed, preset 1 description shown, all SVGs aria-hidden.
  const defaultHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: clientScoped, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(ApiPlaygroundClient)
    )
  );
  const svgTags = [...defaultHtml.matchAll(/<svg\b[^>]*>/g)].map((m) => m[0]);
  assert.ok(svgTags.length >= 5, `${locale}: renders decorative SVG icons`);
  for (const svgTag of svgTags) {
    assert.match(
      svgTag,
      /\baria-hidden="true"/,
      `${locale}: every rendered SVG icon must carry aria-hidden="true": ${svgTag}`
    );
  }
  assert.deepEqual(
    getPressedButtonLabelsInGroup(defaultHtml, 'presets'),
    [expectedPreset1Label],
    `${locale}: default playground presses the list-products preset pill`
  );
  assert.deepEqual(
    getPressedButtonLabelsInGroup(defaultHtml, 'code'),
    ['cURL'],
    `${locale}: default playground presses the cURL snippet mode pill`
  );
  assert.ok(
    defaultHtml.includes(String(messages[locale]!.pgPreset1Desc)),
    `${locale}: default playground renders active preset description`
  );

  // Edited customPath: 0 preset pills pressed, cURL snippet mode pill pressed, stale description cleared.
  const editedPathHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: clientScoped, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(ApiPlaygroundClient, {
        initialMethod: 'GET',
        initialPath: '/api/v1/rate/products?limit=99',
      })
    )
  );
  assert.deepEqual(
    getPressedButtonLabelsInGroup(editedPathHtml, 'presets'),
    [],
    `${locale}: custom path clears aria-pressed="true" on all preset pills`
  );
  assert.deepEqual(
    getPressedButtonLabelsInGroup(editedPathHtml, 'code'),
    ['cURL'],
    `${locale}: custom path keeps cURL snippet mode pill pressed`
  );
  for (let i = 1; i <= 28; i++) {
    assert.equal(
      editedPathHtml.includes(String(messages[locale]![`pgPreset${i}Desc`])),
      false,
      `${locale}: custom path clears stale preset ${i} description`
    );
  }

  // Built-in combo-cart preset renders pressed pill and pgPreset14Desc.
  const comboCartPresetHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: clientScoped, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(ApiPlaygroundClient, {
        initialMethod: 'GET',
        initialPath:
          '/api/v1/rate/combo-cart?items=apple-iphone-16-128gb,apple-iphone-16-plus-256gb&locale=vi',
      })
    )
  );
  const expectedPreset14Label =
    `GET ${String(messages[locale]!.pgPreset14Title)}`
      .replace(/\s+/g, ' ')
      .trim();
  assert.deepEqual(
    getPressedButtonLabelsInGroup(comboCartPresetHtml, 'presets'),
    [expectedPreset14Label],
    `${locale}: combo-cart preset presses the combo-cart preset pill`
  );
  assert.ok(
    comboCartPresetHtml.includes(String(messages[locale]!.pgPreset14Desc)),
    `${locale}: combo-cart preset renders pgPreset14Desc`
  );

  // Built-in businesses-directory, chain-branches, and mcp-tools-list presets (DOS/Rate#3845).
  const businessesPresetHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: clientScoped, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(ApiPlaygroundClient, {
        initialMethod: 'GET',
        initialPath: '/api/v1/rate/businesses?limit=5',
      })
    )
  );
  const expectedPreset15Label =
    `GET ${String(messages[locale]!.pgPreset15Title)}`
      .replace(/\s+/g, ' ')
      .trim();
  assert.deepEqual(
    getPressedButtonLabelsInGroup(businessesPresetHtml, 'presets'),
    [expectedPreset15Label],
    `${locale}: businesses-directory preset presses preset 15 pill`
  );
  assert.ok(
    businessesPresetHtml.includes(String(messages[locale]!.pgPreset15Desc)),
    `${locale}: businesses-directory preset renders pgPreset15Desc`
  );
  assert.ok(
    businessesPresetHtml.includes(String(messages[locale]!.pgCopyShareLinkBtn)),
    `${locale}: playground renders localized Copy share link button`
  );

  const chainBranchesPresetHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: clientScoped, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(ApiPlaygroundClient, {
        initialMethod: 'GET',
        initialPath: '/api/v1/rate/chains/the-gioi-di-dong/branches?limit=5',
      })
    )
  );
  const expectedPreset16Label =
    `GET ${String(messages[locale]!.pgPreset16Title)}`
      .replace(/\s+/g, ' ')
      .trim();
  assert.deepEqual(
    getPressedButtonLabelsInGroup(chainBranchesPresetHtml, 'presets'),
    [expectedPreset16Label],
    `${locale}: chain-branches preset presses preset 16 pill`
  );
  assert.ok(
    chainBranchesPresetHtml.includes(String(messages[locale]!.pgPreset16Desc)),
    `${locale}: chain-branches preset renders pgPreset16Desc`
  );

  const mcpToolsListPresetHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: clientScoped, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(ApiPlaygroundClient, {
        initialMethod: 'POST',
        initialPath: '/api/mcp',
        initialBody: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {},
        }),
      })
    )
  );
  const expectedPreset17Label =
    `POST ${String(messages[locale]!.pgPreset17Title)}`
      .replace(/\s+/g, ' ')
      .trim();
  assert.deepEqual(
    getPressedButtonLabelsInGroup(mcpToolsListPresetHtml, 'presets'),
    [expectedPreset17Label],
    `${locale}: mcp-tools-list POST preset presses preset 17 pill`
  );
  assert.ok(
    mcpToolsListPresetHtml.includes(String(messages[locale]!.pgPreset17Desc)),
    `${locale}: mcp-tools-list POST preset renders pgPreset17Desc`
  );

  // Edited customMethod (POST on GET preset path): 0 preset pills pressed, cURL snippet mode pill pressed.
  const editedMethodHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: clientScoped, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(ApiPlaygroundClient, {
        initialMethod: 'POST',
        initialPath: '/api/v1/rate/products?limit=3&sort=rating_desc',
      })
    )
  );
  assert.deepEqual(
    getPressedButtonLabelsInGroup(editedMethodHtml, 'presets'),
    [],
    `${locale}: changing method clears aria-pressed="true" on GET preset pill`
  );
  assert.deepEqual(
    getPressedButtonLabelsInGroup(editedMethodHtml, 'code'),
    ['cURL'],
    `${locale}: changing method keeps cURL snippet mode pill pressed`
  );

  // Built-in extension-ingest POST preset in Python mode presses extension-ingest and Python pills.
  const ingestPythonHtml = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: clientScoped, timeZone: 'Asia/Ho_Chi_Minh' },
      React.createElement(ApiPlaygroundClient, {
        initialMethod: 'POST',
        initialPath: '/api/v1/rate/extension/ingest',
        initialBody: JSON.stringify({ userConsentOptIn: true }, null, 2),
        initialSnippetMode: 'python',
      })
    )
  );
  assert.deepEqual(
    getPressedButtonLabelsInGroup(ingestPythonHtml, 'presets'),
    [expectedPreset8Label],
    `${locale}: extension-ingest POST preset presses the extension-ingest preset pill`
  );
  assert.deepEqual(
    getPressedButtonLabelsInGroup(ingestPythonHtml, 'code'),
    ['Python'],
    `${locale}: initialSnippetMode="python" presses the Python snippet mode pill`
  );
  assert.ok(
    ingestPythonHtml.includes(String(messages[locale]!.pgPreset8Desc)),
    `${locale}: extension-ingest preset renders pgPreset8Desc`
  );
  const snippetPreMatch = ingestPythonHtml.match(
    /<pre[^>]*data-testid="playground-code-snippet"[^>]*>([\s\S]*?)<\/pre>/
  );
  assert.ok(snippetPreMatch, `${locale}: renders active code snippet <pre>`);
  const pythonPreHtml = snippetPreMatch[1]!;
  assert.ok(
    pythonPreHtml.includes('&quot;userConsentOptIn&quot;: True'),
    `${locale}: rendered Python snippet uses Python True`
  );
  assert.equal(
    pythonPreHtml.includes('&quot;userConsentOptIn&quot;: true'),
    false,
    `${locale}: rendered Python snippet never emits bare JSON true`
  );

  // Selected POST preset badge uses opaque bg-surface + text-ink-warning (not translucent bg-status-warn-bg over bg-brand).
  const selectedPostBadgeMatch = ingestPythonHtml.match(
    /<button\b[^>]*aria-pressed="true"[^>]*>[\s\S]*?<span\b([^>]*)>POST<\/span>/
  );
  assert.ok(
    selectedPostBadgeMatch,
    `${locale}: selected POST preset renders method badge`
  );
  assert.match(selectedPostBadgeMatch[1]!, /\bbg-surface\b/);
  assert.match(selectedPostBadgeMatch[1]!, /\btext-ink-warning\b/);
  assert.doesNotMatch(selectedPostBadgeMatch[1]!, /\bbg-status-warn-bg\b/);

  // Request path input keeps sm:flex-1 without unconditional flex-1 shrinking height in flex-col on mobile.
  const pathInputMatch = defaultHtml.match(
    /<input\b[^>]*data-slot="input"[^>]*class="([^"]*)"[^>]*>/
  );
  assert.ok(pathInputMatch, `${locale}: renders endpoint path Input`);
  assert.match(pathInputMatch[1]!, /\bsm:flex-1\b/);
  assert.doesNotMatch(pathInputMatch[1]!, /(?:^|\s)flex-1(?:\s|$)/);
}

// 4. Source-level guards for all 22 <RouteUiIcon /> icons (7 in ApiPlaygroundClient + 15 in page.tsx:
//    6 original + 4 KPI stat icons + 5 <summary> disclosure chevrons added in DOS/Rate#6938),
//    scope="col" on all 5 <th> cells, and formatNumber(..., locale) on telemetry counters.
const playgroundIconTags = [
  ...playgroundSrc.matchAll(/<RouteUiIcon\b[\s\S]*?\/>/g),
].map((m) => m[0]);
const pageIconTags = [...page.matchAll(/<RouteUiIcon\b[\s\S]*?\/>/g)].map(
  (m) => m[0]
);
assert.equal(
  playgroundIconTags.length,
  7,
  'ApiPlaygroundClient renders 7 decorative RouteUiIcon icons'
);
assert.equal(
  pageIconTags.length,
  14,
  'developers/page.tsx renders 14 decorative RouteUiIcon icons (hero badge icon removed in #7142)'
);
for (const tag of [...playgroundIconTags, ...pageIconTags]) {
  assert.match(
    tag,
    /\baria-hidden="true"/,
    `Decorative RouteUiIcon must include aria-hidden="true": ${tag}`
  );
}

const thTags = [...page.matchAll(/<(?:th|TableHead)\b[^>]*>/g)].map(
  (m) => m[0]
);
assert.equal(
  thTags.length,
  5,
  'developers/page.tsx endpoint table has 5 <th> headers'
);
for (const thTag of thTags) {
  assert.match(
    thTag,
    /\bscope="col"/,
    `Endpoint table <th> must include scope="col": ${thTag}`
  );
}

for (const statField of [
  'stats.masterProductsCount',
  'stats.priceObservationsCount',
  'stats.totalReviewsCount',
  'stats.merchantsCount',
]) {
  assert.ok(
    page.includes(`formatNumber(${statField}, locale)`),
    `developers/page.tsx formats ${statField} via formatNumber(..., locale)`
  );
  assert.equal(
    page.includes(`{${statField}}`),
    false,
    `developers/page.tsx must not render unformatted {${statField}}`
  );
}
assert.ok(
  playgroundSrc.includes('formatNumber(latencyMs, locale)'),
  'ApiPlaygroundClient formats latencyMs with formatNumber(latencyMs, locale)'
);
assert.equal(formatNumber(12_345, 'vi'), '12.345');
assert.equal(formatNumber(12_345, 'en'), '12,345');

// 5. Async unit tests for executePlaygroundRequest (400 validation, non-JSON 404/429/502/204,
//    200 JSON, and network failure clearing latencyMs).
async function runAsyncPlaygroundTests() {
  let clock = 100;
  const now = () => clock;

  // 200 JSON response sets statusCode and latencyMs.
  const okRes = await executePlaygroundRequest({
    method: 'GET',
    customPath: '/api/v1/rate/stats',
    requestBody: '',
    invalidPathMessage: 'Invalid path',
    connectErrorMessage: 'Connect error',
    now,
    fetchImpl: async () => {
      clock += 37;
      return new Response('{"ok":true,"count":42}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.latencyMs, 37);
  assert.deepEqual(JSON.parse(okRes.responseJson), { ok: true, count: 42 });

  // Validation rejection (400) clears latencyMs to null.
  const invalidRes = await executePlaygroundRequest({
    method: 'GET',
    customPath: 'https://evil.example/api/v1/rate/stats',
    requestBody: '',
    invalidPathMessage: 'Invalid path',
    connectErrorMessage: 'Connect error',
    now,
    fetchImpl: async () => {
      throw new Error('must not call fetch on invalid path');
    },
  });
  assert.equal(invalidRes.statusCode, 400);
  assert.equal(invalidRes.latencyMs, null);
  assert.deepEqual(JSON.parse(invalidRes.responseJson), {
    error: 'Invalid path',
  });

  // Non-JSON HTTP statuses (404 HTML, 429 plain text, 502 plain text, 204 empty)
  // preserve real res.status instead of overwriting with 500.
  const nonJsonCases = [
    { status: 404, raw: '<!DOCTYPE html><html><body>Not Found</body></html>' },
    { status: 429, raw: 'Too Many Requests: retry after 60s' },
    { status: 502, raw: '502 Bad Gateway' },
    { status: 204, raw: '' },
  ] as const;

  for (const c of nonJsonCases) {
    const res = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/unknown',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      now,
      fetchImpl: async () => {
        clock += 19;
        return new Response(c.status === 204 ? null : c.raw, {
          status: c.status,
          headers: { 'Content-Type': 'text/plain' },
        });
      },
    });
    assert.equal(
      res.statusCode,
      c.status,
      `non-JSON HTTP ${c.status} must not be overwritten with 500`
    );
    assert.equal(res.latencyMs, 19);
    assert.deepEqual(JSON.parse(res.responseJson), {
      status: c.status,
      body: c.status === 204 ? null : c.raw,
    });
  }

  // Oversized non-JSON response body is bounded cleanly.
  const hugePayload = formatPlaygroundResponsePayload('x'.repeat(20_000), 502);
  const parsedHuge = JSON.parse(hugePayload) as {
    status: number;
    body: string;
  };
  assert.equal(parsedHuge.status, 502);
  assert.equal(parsedHuge.body.length, 16_387);

  // Runtime payload verification: fetchSnippet and executePlaygroundRequest preserve >53-bit ints, top-level null, and deep arrays.
  assert.equal(
    await executeFetchSnippetBody(unsafeIntSnippets.fetchSnippet),
    '{"id":9007199254740993,"neg":-9007199254740993}',
    'fetchSnippet sends exact >53-bit integer digits at runtime'
  );
  assert.equal(
    await executeFetchSnippetBody(topNullSnippets.fetchSnippet),
    'null',
    'fetchSnippet sends literal "null" body for top-level JSON null'
  );
  assert.equal(
    await executeFetchSnippetBody(deepNestedSnippets.fetchSnippet),
    deepNestedBody,
    'fetchSnippet sends exact 2,000-level array payload without stack overflow or expansion'
  );

  let sentRunBody: unknown = undefined;
  await executePlaygroundRequest({
    method: 'POST',
    customPath: '/api/v1/rate/extension/ingest',
    requestBody: '{"id":9007199254740993}',
    invalidPathMessage: 'Invalid path',
    connectErrorMessage: 'Connect error',
    now,
    fetchImpl: async (_input, init) => {
      sentRunBody = init?.body;
      return new Response('{"ok":true}', { status: 200 });
    },
  });
  assert.equal(
    sentRunBody,
    '{"id":9007199254740993}',
    'executePlaygroundRequest sends >53-bit integer digits unchanged'
  );

  // Network error sets statusCode 500 and clears latencyMs to null.
  const netErrRes = await executePlaygroundRequest({
    method: 'POST',
    customPath: '/api/v1/rate/extension/ingest',
    requestBody: '{"userConsentOptIn":true}',
    invalidPathMessage: 'Invalid path',
    connectErrorMessage: 'Connect error',
    now,
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  assert.equal(netErrRes.statusCode, 500);
  assert.equal(netErrRes.latencyMs, null);
  assert.deepEqual(JSON.parse(netErrRes.responseJson), {
    error: 'Connect error',
    details: 'Failed to fetch',
  });

  // DOS/Rate#2095: Generalized non-5-category/criteria copy and 5-star CSV label across vi/en/cs.
  const staleCopyRe =
    /5 criteria|5-criteria|5 sub-criteria|5 tiêu chí|5 kritéri|phones, laptops, tablets|điện thoại, laptop, máy tính bảng|telefonů, notebooků, tabletů|10 scale\)|thang 10|škála 10/i;
  for (const locale of ['vi', 'en'] as const) {
    const cat = fullCatalogs[locale] as Record<string, Record<string, unknown>>;
    const targets: Array<[string, string]> = [
      ['authPortal.feature2Desc', String(cat.authPortal?.feature2Desc ?? '')],
      ['authPortal.trustSubtitle', String(cat.authPortal?.trustSubtitle ?? '')],
      [
        'leaderboard.metaDescription',
        String(cat.leaderboard?.metaDescription ?? ''),
      ],
      ['leaderboard.subtitle', String(cat.leaderboard?.subtitle ?? '')],
      [
        'leaderboard.customizeWeightsBtn',
        String(cat.leaderboard?.customizeWeightsBtn ?? ''),
      ],
      ['reviews.writeFormHeading', String(cat.reviews?.writeFormHeading ?? '')],
      [
        'reviews.avg5CriteriaLabel',
        String(cat.reviews?.avg5CriteriaLabel ?? ''),
      ],
      ['developers.ep13Summary', String(cat.developers?.ep13Summary ?? '')],
      ['developers.pgPreset5Desc', String(cat.developers?.pgPreset5Desc ?? '')],
      [
        'developers.mcpTools.compare_devices_by_use_case',
        String(
          (cat.developers?.mcpTools as Record<string, unknown> | undefined)
            ?.compare_devices_by_use_case ?? ''
        ),
      ],
      [
        'compare.csvRowExpertScore10',
        String(cat.compare?.csvRowExpertScore10 ?? ''),
      ],
    ];
    for (const [label, value] of targets) {
      assert.ok(
        value.trim().length > 0,
        `${locale}.${label} must be non-empty`
      );
      assert.equal(
        /[\u2013\u2014]/.test(value),
        false,
        `${locale}.${label} must contain zero em/en-dashes`
      );
      if (label === 'compare.csvRowExpertScore10') {
        assert.doesNotMatch(
          value,
          /10 scale|thang 10|škála 10/i,
          `${locale}.${label} must use 5-star scale`
        );
      } else {
        assert.doesNotMatch(
          value,
          staleCopyRe,
          `${locale}.${label} must not hardcode 5-category or 5-criteria copy: ${value}`
        );
      }
    }
    assert.ok(
      String(cat.reviews?.writeFormHeading ?? '').includes('{productName}'),
      `${locale}.reviews.writeFormHeading must preserve {productName}`
    );
  }

  // DOS/Rate#4281: /developers /deals summary documents in-band priceSpreadLeaders platformCount semantics.
  for (const locale of ['vi', 'en'] as const) {
    const ep18Summary = String(messages[locale]!.ep18Summary ?? '');
    assert.ok(
      ep18Summary.includes('priceSpreadLeaders') &&
        ep18Summary.includes('platformCount') &&
        ep18Summary.includes('offerCount') &&
        ep18Summary.includes('medianPrice'),
      `${locale}.developers.ep18Summary must document priceSpreadLeaders, platformCount, offerCount, and medianPrice`
    );
    assert.equal(
      /[\u2013\u2014]/.test(ep18Summary),
      false,
      `${locale}.developers.ep18Summary must contain zero em/en-dashes`
    );
  }
  assert.notEqual(
    messages.vi!.ep18Summary,
    messages.en!.ep18Summary,
    'vi.developers.ep18Summary must be localized'
  );

  // DOS/Rate#6423: Plain-text /developers UI keys must not contain literal markdown backticks.
  const plainTextUiKeys = ['endpointsSubtitle', 'pgRequestBodyLabel'] as const;
  for (const locale of ['vi', 'en'] as const) {
    const dev = messages[locale]!;
    for (const key of plainTextUiKeys) {
      const value = String(dev[key] ?? '');
      assert.ok(
        value.trim().length > 0,
        `${locale}.developers.${key} must be non-empty`
      );
      assert.equal(
        value.includes('`'),
        false,
        `${locale}.developers.${key} must not contain literal markdown backticks: ${value}`
      );
      assert.equal(
        /[\u2013\u2014]/.test(value),
        false,
        `${locale}.developers.${key} must contain zero em/en-dashes`
      );
    }
    assert.ok(
      String(dev.endpointsSubtitle).includes(
        'Access-Control-Allow-Origin: *'
      ) && String(dev.endpointsSubtitle).includes('Stale-While-Revalidate'),
      `${locale}.developers.endpointsSubtitle must preserve header and directive names`
    );
    assert.ok(
      String(dev.pgRequestBodyLabel).includes('application/json'),
      `${locale}.developers.pgRequestBodyLabel must preserve application/json`
    );
  }
  assert.notEqual(
    messages.vi!.endpointsSubtitle,
    messages.en!.endpointsSubtitle,
    'vi.developers.endpointsSubtitle must be localized'
  );
  assert.notEqual(
    messages.vi!.pgRequestBodyLabel,
    messages.en!.pgRequestBodyLabel,
    'vi.developers.pgRequestBodyLabel must be localized'
  );

  // DOS/Rate#3729: Brand & agentic search accuracy on /developers
  assert.ok(
    page.includes('Rate API') && page.includes('Rate MCP Server'),
    'developers/page.tsx must explicitly feature "Rate API" and "Rate MCP Server"'
  );
  const metadataSection = page.slice(
    page.indexOf('function buildDevelopersSeoTitle'),
    page.indexOf('const TEN_FIELD_GROUPS')
  );
  assert.ok(
    metadataSection.includes('Rate API') &&
      metadataSection.includes('Rate MCP Server'),
    'developers/page.tsx generateMetadata must feature "Rate API" and "Rate MCP Server"'
  );
  const h1Match = page.match(/<h1\b[\s\S]*?<\/h1>/);
  assert.ok(h1Match, 'developers/page.tsx must render an <h1>');
  assert.ok(
    h1Match[0].includes('Rate API') && h1Match[0].includes('Rate MCP Server'),
    'developers/page.tsx primary <h1> must feature "Rate API" and "Rate MCP Server"'
  );

  console.warn(
    '  ✅ /developers playground snippets, HTTP status preservation, preset sync, brand accuracy & a11y (#1747, #3729)'
  );
}

runAsyncPlaygroundTests().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

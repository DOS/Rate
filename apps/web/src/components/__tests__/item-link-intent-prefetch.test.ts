import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// DOS/Rate#2916: the versus pages and /deals link to product pages with a plain
// Link, which Next prefetches as soon as it is in view. The prefetch preloads the
// product page's stylesheet (the offers table) into a page that never applies it,
// so Chrome warns "preloaded but not used" on every load. These links prefetch on
// intent (IntentLink) instead; a visitor who hovers or taps still gets the
// prefetch before the click.
const dir = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.join(dir, rel), 'utf8');

function main() {
  console.log('🧪 product links prefetch on intent suite (DOS/Rate#2916)');

  const deals = read('../deals/DealFinderWorkspace.tsx');
  assert.doesNotMatch(deals, /<Link\b/, 'every deal link is an IntentLink');
  assert.equal((deals.match(/<IntentLink\b/g) ?? []).length, 5);

  const scoreboard = read('../compare/VersusInteractiveScoreboard.tsx');
  assert.match(
    scoreboard,
    /<IntentLink[^>]*href=\{score[AB]\.productHref\}/,
    'the scoreboard product links'
  );
  assert.doesNotMatch(scoreboard, /<Link[^>]*productHref/);

  const workspace = read('../compare/CompareWorkspace.tsx');
  assert.doesNotMatch(
    workspace,
    /<Link\s+href=\{(?:`\$\{)?getMasterProductHref/,
    'the compare workspace product links'
  );
  assert.ok(/<IntentLink\s+href=\{getMasterProductHref/.test(workspace));

  console.log(
    '✅ product links prefetch on intent suite passed (DOS/Rate#2916)'
  );
}

main();

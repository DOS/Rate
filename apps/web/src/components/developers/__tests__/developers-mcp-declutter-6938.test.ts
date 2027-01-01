import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MCP_TOOL_DEFINITIONS } from '../../../server/rate/mcp';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const developersPagePath = join(webSrcDir, 'app/[locale]/developers/page.tsx');
const mcpPagePath = join(webSrcDir, 'app/[locale]/mcp/page.tsx');
const mcpClientPath = join(webSrcDir, 'components/mcp/McpPlaygroundClient.tsx');

const DASH_RE = /[\u2013\u2014]|&[mn]dash;/i;
const SUB_12PX_RE = /\btext-\[(?:[0-9]|1[01])(?:\.\d+)?px\]/;

function extractQuotedArrayEntries(block: string): string[] {
  return [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

function assertNoHeadingsInsideSummary(src: string, fileLabel: string): void {
  const summaries = [...src.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/g)];
  assert.ok(summaries.length > 0, `${fileLabel} must use native <summary>`);
  for (const match of summaries) {
    assert.doesNotMatch(
      match[1]!,
      /<h[1-6]\b/i,
      `${fileLabel} must never nest headings inside <summary>`
    );
    assert.match(
      match[0],
      /\bmin-h-\[44px\]/,
      `${fileLabel} <summary> must enforce 44px mobile tap target`
    );
  }
}

type SyntheticPromptKeyEvent = {
  key: string;
  shiftKey: boolean;
  nativeEvent: {
    isComposing: boolean;
    keyCode: number;
  };
  preventDefault: () => void;
  stopPropagation: () => void;
};

function extractPromptCompletionKeyDownHandler(
  src: string
): (
  event: SyntheticPromptKeyEvent,
  promptCompleteLoading: boolean,
  handleRequestPromptCompletion: () => void
) => void {
  const inputAnchor = 'id={promptCompletionQueryId}';
  const inputStart = src.indexOf(inputAnchor);
  assert.notEqual(
    inputStart,
    -1,
    'expected promptCompletionQueryId input in McpPlaygroundClient.tsx'
  );
  const inputEnd = src.indexOf('/>', inputStart);
  assert.notEqual(inputEnd, -1, 'expected closing /> for prompt input');
  const inputBlock = src.slice(inputStart, inputEnd);
  const match = inputBlock.match(
    /onKeyDown=\{\(event\)\s*=>\s*\{([\s\S]*?)\n\s{32}\}\}/
  );
  assert.ok(
    match?.[1],
    'expected inline onKeyDown handler on promptCompletionQueryId input'
  );
  return new Function(
    'event',
    'promptCompleteLoading',
    'handleRequestPromptCompletion',
    match[1]
  ) as (
    event: SyntheticPromptKeyEvent,
    promptCompleteLoading: boolean,
    handleRequestPromptCompletion: () => void
  ) => void;
}

describe('DOS/Rate#6938 /developers and /mcp declutter + Safari IME safety', () => {
  it('groups all 21 MCP tools and 28 REST endpoints cleanly into <details> on /developers with single read-only note', () => {
    const src = readFileSync(developersPagePath, 'utf8');

    // Exact 21 MCP tool keys covered once across MCP_TOOL_GROUPS
    const toolKeysMatch = src.match(
      /const MCP_TOOL_KEYS = \[([\s\S]*?)\] as const;/
    );
    assert.ok(toolKeysMatch, 'expected MCP_TOOL_KEYS array');
    const allToolKeys = extractQuotedArrayEntries(toolKeysMatch[1]!);
    assert.equal(allToolKeys.length, 21);

    const toolGroupsMatch = src.match(
      /const MCP_TOOL_GROUPS: readonly McpToolGroupSpec\[\] = \[([\s\S]*?)\] as const;/
    );
    assert.ok(toolGroupsMatch, 'expected MCP_TOOL_GROUPS array');
    const groupToolsBlocks = [
      ...toolGroupsMatch[1]!.matchAll(/tools:\s*\[([\s\S]*?)\]/g),
    ];
    assert.equal(groupToolsBlocks.length, 4);
    const groupedTools = groupToolsBlocks.flatMap((m) =>
      extractQuotedArrayEntries(m[1]!)
    );
    assert.equal(groupedTools.length, 21);
    assert.deepEqual([...groupedTools].sort(), [...allToolKeys].sort());
    assert.match(toolGroupsMatch[1]!, /defaultOpen:\s*true/);

    // No redundant stacked hero badge above <h1> (DOS/Rate#7142)
    assert.equal(
      src.includes("t('heroBadge')"),
      false,
      'developers/page.tsx must not render redundant stacked heroBadge above <h1>'
    );
    assert.match(
      src,
      /<div className="lg:col-span-8">\s*<h1\b/,
      'developers/page.tsx hero primary column must start directly with <h1>'
    );

    // No repeated per-card Read-only badge
    assert.equal(
      src.includes("t('mcpReadOnlyBadge')"),
      false,
      'developers/page.tsx must replace 21 repeated mcpReadOnlyBadge pills with a section note'
    );
    assert.match(src, /declutterCopy\.mcpReadOnlySectionNote/);

    // Exact 28 REST endpoints covered once across ENDPOINT_GROUP_PATHS
    const specStart = src.indexOf(
      'const apiEndpointsSpec: ApiEndpointSpec[] = ['
    );
    const specEnd = src.indexOf('];', specStart);
    assert.ok(specStart !== -1 && specEnd !== -1);
    const specBlock = src.slice(specStart, specEnd);
    const specKeys = [
      ...specBlock.matchAll(/method:\s*'(GET|POST)',\s*path:\s*'([^']+)'/g),
    ].map((m) => `${m[1]} ${m[2]}`);
    assert.equal(specKeys.length, 28);

    const epGroupsMatch = src.match(
      /const ENDPOINT_GROUP_PATHS:[\s\S]*?=\s*\{([\s\S]*?)\n\};/
    );
    assert.ok(epGroupsMatch, 'expected ENDPOINT_GROUP_PATHS');
    const groupedEndpoints = extractQuotedArrayEntries(epGroupsMatch[1]!);
    assert.equal(groupedEndpoints.length, 28);
    assert.deepEqual([...groupedEndpoints].sort(), [...specKeys].sort());

    // Hero CTA noise reduced: 1 primary + 3 ghost secondary
    const heroMatch = src.match(
      /<div className="flex flex-wrap items-center gap-\[8px\]">([\s\S]*?)<\/div>/
    );
    assert.ok(heroMatch);
    assert.equal((heroMatch[1]!.match(/variant="primary"/g) ?? []).length, 1);
    assert.equal((heroMatch[1]!.match(/variant="ghost"/g) ?? []).length, 3);
    assert.equal((heroMatch[1]!.match(/variant="outline"/g) ?? []).length, 0);

    // 4 live KPI stat icons present
    for (const iconName of [
      'layers',
      'lightningChargeFill',
      'shieldCheck',
      'shop',
    ] as const) {
      assert.match(
        src,
        new RegExp(`name="${iconName}"\\s+size=\\{14\\}`),
        `KPI card must include crisp ${iconName} icon`
      );
    }

    // Code blocks never wrap rate.vn mid-word and remain keyboard-focusable (WCAG 2.1.1 / scrollable-region-focusable)
    const devPreTags = [...src.matchAll(/<pre\b[\s\S]*?>/g)].map((m) => m[0]);
    assert.equal(devPreTags.length, 2);
    for (const pre of devPreTags) {
      assert.match(pre, /\brole="region"/);
      assert.match(pre, /\baria-labelledby="dev-snippet-/);
      assert.match(pre, /\btabIndex=\{0\}/);
      assert.match(pre, /\boverflow-x-auto\b/);
      assert.match(pre, /\bwhitespace-pre\b/);
      assert.match(pre, /\bfocus-visible:outline-2\b/);
      assert.doesNotMatch(
        pre,
        /\bwhitespace-pre-wrap\b|\bbreak-(?:all|words)\b/
      );
    }
    assert.doesNotMatch(src, /<summary[\s\S]*?\btruncate\b[\s\S]*?<\/summary>/);

    // Prose width cap + @media screen content-visibility + accessible <summary>
    assert.match(
      src,
      /data-testid="developers-hero-subtitle"[\s\S]*?max-w-\[65ch\]/
    );
    assert.match(
      src,
      /\[@media_screen\]:\[content-visibility:auto\] \[@media_screen\]:\[contain-intrinsic-block-size:auto_/
    );
    assertNoHeadingsInsideSummary(src, 'developers/page.tsx');

    // Typography floor & no em/en-dashes
    assert.doesNotMatch(src, DASH_RE);
    assert.doesNotMatch(src, SUB_12PX_RE);
  });

  it('compacts /mcp KPI strip into pills, collapses reference sections into <details>, and fixes curl wrap', () => {
    const src = readFileSync(mcpPagePath, 'utf8');

    // All 21 live MCP tool definitions mapped cleanly into 4 groups
    const groupsMatch = src.match(
      /const MCP_TOOL_GROUP_NAMES:[\s\S]*?=\s*\{([\s\S]*?)\n\};/
    );
    assert.ok(groupsMatch, 'expected MCP_TOOL_GROUP_NAMES');
    const groupedNames = extractQuotedArrayEntries(groupsMatch[1]!);
    const liveNames = MCP_TOOL_DEFINITIONS.map((t) => t.name);
    assert.equal(groupedNames.length, liveNames.length);
    assert.deepEqual([...groupedNames].sort(), [...liveNames].sort());

    // Zero repeated per-card readOnlyBadge pills
    assert.equal(
      src.includes('{copy.readOnlyBadge}'),
      false,
      'mcp/page.tsx must replace repeated readOnlyBadge pills with a single section note'
    );
    assert.match(src, /declutterCopy\.readOnlySectionNote/);

    // Compact pill layout on mcp-surface-summary
    const dlMatch = src.match(
      /<dl[\s\S]*?data-testid="mcp-surface-summary"[\s\S]*?<\/dl>/
    );
    assert.ok(dlMatch);
    assert.match(dlMatch[0], /\bpy-\[8px\]/);
    assert.match(dlMatch[0], /\btext-\[16px\]/);
    assert.match(dlMatch[0], /\bjustify-between\b/);

    // All 5 code blocks use whitespace-pre without break-all and remain keyboard-focusable (WCAG 2.1.1)
    const mcpPreTags = [...src.matchAll(/<pre\b[\s\S]*?>/g)].map((m) => m[0]);
    assert.equal(mcpPreTags.length, 5);
    for (const pre of mcpPreTags) {
      assert.match(pre, /\brole="region"/);
      assert.match(pre, /\baria-labelledby="mcp-snippet-/);
      assert.match(pre, /\btabIndex=\{0\}/);
      assert.match(pre, /\boverflow-x-auto\b/);
      assert.match(pre, /\bwhitespace-pre\b/);
      assert.match(pre, /\bfocus-visible:outline-2\b/);
      assert.doesNotMatch(
        pre,
        /\bwhitespace-pre-wrap\b|\bbreak-(?:all|words)\b/
      );
    }
    assert.doesNotMatch(src, /<summary[\s\S]*?\btruncate\b[\s\S]*?<\/summary>/);

    // Accessible <summary>, prose cap, below-fold content-visibility
    assert.match(src, /data-testid="mcp-hero-subtitle"[\s\S]*?max-w-\[65ch\]/);
    assert.match(
      src,
      /\[@media_screen\]:\[content-visibility:auto\] \[@media_screen\]:\[contain-intrinsic-block-size:auto_/
    );
    assertNoHeadingsInsideSummary(src, 'mcp/page.tsx');

    // Typography floor & no em/en-dashes
    assert.doesNotMatch(src, DASH_RE);
    assert.doesNotMatch(src, SUB_12PX_RE);
  });

  it('guards promptCompletionQueryId Enter keydown against Safari IME keyCode 229 and isComposing', () => {
    const clientSrc = readFileSync(mcpClientPath, 'utf8');
    const handler = extractPromptCompletionKeyDownHandler(clientSrc);

    const runCase = (
      key: string,
      isComposing: boolean,
      keyCode: number,
      shiftKey = false,
      loading = false
    ) => {
      let submitted = 0;
      let prevented = 0;
      let stopped = 0;
      handler(
        {
          key,
          shiftKey,
          nativeEvent: { isComposing, keyCode },
          preventDefault: () => {
            prevented += 1;
          },
          stopPropagation: () => {
            stopped += 1;
          },
        },
        loading,
        () => {
          submitted += 1;
        }
      );
      return { submitted, prevented, stopped };
    };

    assert.deepEqual(
      runCase('Enter', true, 13),
      { submitted: 0, prevented: 0, stopped: 0 },
      'Enter with isComposing=true must not submit'
    );
    assert.deepEqual(
      runCase('Enter', false, 229),
      { submitted: 0, prevented: 0, stopped: 0 },
      'Enter with nativeEvent.keyCode=229 (Safari WebKit IME) must not submit'
    );
    assert.deepEqual(
      runCase('Enter', false, 13, true),
      { submitted: 0, prevented: 0, stopped: 0 },
      'Shift+Enter must not submit'
    );
    assert.deepEqual(
      runCase('Enter', false, 13, false, true),
      { submitted: 0, prevented: 1, stopped: 1 },
      'Enter while loading prevents default without duplicate submit'
    );
    assert.deepEqual(
      runCase('Enter', false, 13),
      { submitted: 1, prevented: 1, stopped: 1 },
      'Regular Enter submits prompt completion'
    );
  });
});

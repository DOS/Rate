import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_MCP_BODY_BYTES,
  MAX_MCP_CHAIN_BRANCH_LIMIT,
  MAX_MCP_RESULT_ITEMS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
} from '@/server/rate/mcp';
import { MAX_SHOPPING_INTENT_MATCH_LIMIT } from '@/server/rate/shopping-intent';

function getToolLimitMaximum(toolName: string): number | undefined {
  const tool = MCP_TOOL_DEFINITIONS.find((entry) => entry.name === toolName);
  assert.ok(tool, `Expected MCP tool definition for ${toolName}`);
  const properties = (
    tool.inputSchema as { properties?: Record<string, unknown> }
  ).properties;
  const limitSchema = properties?.limit as { maximum?: unknown } | undefined;
  return typeof limitSchema?.maximum === 'number'
    ? limitSchema.maximum
    : undefined;
}

describe('DOS/Rate#6834 MCP limit documentation parity', () => {
  it('matches runtime tool schema maximums for default and exception limits', () => {
    assert.equal(MAX_MCP_RESULT_ITEMS, 10);
    assert.equal(MAX_SHOPPING_INTENT_MATCH_LIMIT, 20);
    assert.equal(MAX_MCP_CHAIN_BRANCH_LIMIT, 50);

    const exceptions = new Map<string, number>([
      ['match_shopping_intent', MAX_SHOPPING_INTENT_MATCH_LIMIT],
      ['get_chain_branches', MAX_MCP_CHAIN_BRANCH_LIMIT],
    ]);

    for (const tool of MCP_TOOL_DEFINITIONS) {
      const limitMax = getToolLimitMaximum(tool.name);
      if (limitMax === undefined) {
        continue;
      }
      const expected = exceptions.get(tool.name) ?? MAX_MCP_RESULT_ITEMS;
      assert.equal(
        limitMax,
        expected,
        `${tool.name} limit.maximum (${limitMax}) must match documented cap (${expected})`
      );
    }
  });

  it('qualifies limit caps accurately in /llms.txt without unqualified global claims', () => {
    const llmsTxt = buildRateLlmsTxt();
    assert.equal(
      /[\u2013\u2014]/.test(llmsTxt),
      false,
      'llms.txt must contain zero em-dashes or en-dashes'
    );
    assert.ok(
      Buffer.byteLength(llmsTxt, 'utf8') <= 20 * 1024,
      `llms.txt exceeded 20 KB: ${Buffer.byteLength(llmsTxt, 'utf8')} bytes`
    );

    const protocolLine = llmsTxt
      .split('\n')
      .find((line) => line.startsWith('- Protocol Versions:'));
    assert.ok(protocolLine, 'llms.txt must include Protocol Versions line');
    assert.equal(
      protocolLine.includes(`body \`<= ${MAX_MCP_BODY_BYTES}\` bytes`),
      true
    );
    assert.equal(
      protocolLine.includes(
        `\`limit <= ${MAX_MCP_RESULT_ITEMS}\` default (\`<= ${MAX_SHOPPING_INTENT_MATCH_LIMIT}\` for \`match_shopping_intent\`, \`<= ${MAX_MCP_CHAIN_BRANCH_LIMIT}\` for \`get_chain_branches\`)`
      ),
      true,
      `Unexpected llms.txt protocol limit text: ${protocolLine}`
    );

    // Must not reintroduce bare unqualified "`limit <= 10`," on the protocol summary line
    assert.equal(
      protocolLine.includes('`limit <= 10`,'),
      false,
      'llms.txt protocol line must not claim an unqualified global limit <= 10'
    );

    const matchToolLine = llmsTxt
      .split('\n')
      .find((line) => line.includes('`match_shopping_intent`:'));
    assert.ok(matchToolLine, 'llms.txt must document match_shopping_intent');
    assert.equal(
      matchToolLine.includes(`\`limit\` 1..${MAX_SHOPPING_INTENT_MATCH_LIMIT}`),
      true
    );

    const branchesToolLine = llmsTxt
      .split('\n')
      .find((line) => line.includes('`get_chain_branches`:'));
    assert.ok(branchesToolLine, 'llms.txt must document get_chain_branches');
    assert.equal(
      branchesToolLine.includes(`\`limit\` 1..${MAX_MCP_CHAIN_BRANCH_LIMIT}`),
      true
    );
  });

  it('qualifies limit caps accurately in /llms-full.txt without unqualified global claims', () => {
    const llmsFullTxt = buildRateLlmsFullTxt();
    assert.equal(
      /[\u2013\u2014]/.test(llmsFullTxt),
      false,
      'llms-full.txt must contain zero em-dashes or en-dashes'
    );
    assert.ok(
      Buffer.byteLength(llmsFullTxt, 'utf8') <= 30 * 1024,
      `llms-full.txt exceeded 30 KB: ${Buffer.byteLength(llmsFullTxt, 'utf8')} bytes`
    );

    const limitsLine = llmsFullTxt
      .split('\n')
      .find((line) => line.startsWith('- Limits:'));
    assert.ok(limitsLine, 'llms-full.txt must include Limits line');
    assert.equal(
      limitsLine.includes(`body <= ${MAX_MCP_BODY_BYTES} bytes`),
      true
    );
    assert.equal(
      limitsLine.includes(
        `max ${MAX_MCP_RESULT_ITEMS} items per call default (${MAX_SHOPPING_INTENT_MATCH_LIMIT} for \`match_shopping_intent\`, ${MAX_MCP_CHAIN_BRANCH_LIMIT} for \`get_chain_branches\`)`
      ),
      true,
      `Unexpected llms-full.txt Limits text: ${limitsLine}`
    );

    // Must not reintroduce bare unqualified "max 10 items per call," on the Limits summary line
    assert.equal(
      limitsLine.includes('max 10 items per call,'),
      false,
      'llms-full.txt Limits line must not claim an unqualified global max 10 items per call'
    );
  });

  it('keeps buildRateWellKnownMcpDescriptor maxItemsPerCall backwards-compatible at 10', () => {
    const descriptor = buildRateWellKnownMcpDescriptor() as {
      authentication?: {
        rateLimit?: {
          maxItemsPerCall?: number;
        };
      };
    };
    assert.equal(
      descriptor.authentication?.rateLimit?.maxItemsPerCall,
      MAX_MCP_RESULT_ITEMS
    );
    assert.equal(descriptor.authentication?.rateLimit?.maxItemsPerCall, 10);
  });
});

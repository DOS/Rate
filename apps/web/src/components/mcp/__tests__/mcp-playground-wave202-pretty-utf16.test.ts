import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MCP_PLAYGROUND_MAX_PRETTY_CHARS,
  executeAiDigestInspectorCall,
  executeMcpPlaygroundCall,
  parseAiDigestInspectorResponse,
  parseMcpRpcResponse,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const configPath = join(here, '..', 'mcp-playground-config.ts');
const TRUNCATED_SUFFIX = '\n... (truncated)';
const DASH_RE = new RegExp('[\\u2013\\u2014]|&[mn]dash;', 'i');
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertNoLoneSurrogates(value: string, label: string): void {
  assert.equal(
    LONE_SURROGATE_RE.test(value),
    false,
    `Unexpected lone surrogate in ${label}`
  );
}

function assertCleanTruncated(
  output: string,
  maxChars: number,
  label: string
): string {
  assert.ok(output.endsWith(TRUNCATED_SUFFIX), `${label} missing suffix`);
  const body = output.slice(0, -TRUNCATED_SUFFIX.length);
  assert.equal(body.length, maxChars - 1, `${label} should back off by 1 unit`);
  assertNoLoneSurrogates(body, label);
  return body;
}

function makeStraddlingJson(targetLength: number): string {
  const shell = JSON.stringify({ text: '' }, null, 2);
  const prefixLen = shell.indexOf('""') + 1;
  const padLen = targetLength - 1 - prefixLen;
  return JSON.stringify({ text: `${'a'.repeat(padLen)}🔥tail` });
}

function makeThrowingToStringProxy(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'toString' || prop === Symbol.toPrimitive) {
          return () => {
            throw new Error('hostile toString');
          };
        }
        return undefined;
      },
    }
  );
}

function makeThrowingMessageProxy(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'message') {
          throw new Error('hostile message getter');
        }
        if (prop === 'toString' || prop === Symbol.toPrimitive) {
          return () => {
            throw new Error('hostile toString');
          };
        }
        return undefined;
      },
    }
  );
}

describe('MCP Playground Wave 202 UTF-16 pretty-print caps & safe errors (DOS/Rate#6158)', () => {
  it('parseAiDigestInspectorResponse handles straddling emojis across all 4 branches', () => {
    const baseOpts = {
      locale: 'en' as const,
      limit: 5,
      requestUrl: '/api/ai/digest?format=json&locale=en&limit=5',
    };

    // 1. Truncated branch
    const truncatedInput = `${'x'.repeat(MCP_PLAYGROUND_MAX_PRETTY_CHARS - 1)}\uD83D🔥tail`;
    const truncatedRes = parseAiDigestInspectorResponse(
      truncatedInput,
      200,
      12,
      {
        ...baseOpts,
        format: 'json',
        truncated: true,
        byteLength: truncatedInput.length,
      }
    );
    assert.equal(truncatedRes.errorKind, 'too_large');
    const truncatedBody = assertCleanTruncated(
      truncatedRes.output,
      MCP_PLAYGROUND_MAX_PRETTY_CHARS,
      'digest truncated'
    );
    assert.equal(
      truncatedBody,
      'x'.repeat(MCP_PLAYGROUND_MAX_PRETTY_CHARS - 1)
    );

    // 2. Valid JSON pretty-print branch
    const prettyJsonInput = makeStraddlingJson(MCP_PLAYGROUND_MAX_PRETTY_CHARS);
    const prettyJsonRes = parseAiDigestInspectorResponse(
      prettyJsonInput,
      200,
      10,
      {
        ...baseOpts,
        format: 'json',
      }
    );
    assert.equal(prettyJsonRes.ok, true);
    assertCleanTruncated(
      prettyJsonRes.output,
      MCP_PLAYGROUND_MAX_PRETTY_CHARS,
      'digest valid json'
    );

    // 3. Invalid JSON body preview branch
    const invalidJsonInput = `not-json:${'b'.repeat(MCP_PLAYGROUND_MAX_PRETTY_CHARS - 10)}\uDC00🔥end`;
    const invalidJsonRes = parseAiDigestInspectorResponse(
      invalidJsonInput,
      200,
      9,
      {
        ...baseOpts,
        format: 'json',
      }
    );
    assert.equal(invalidJsonRes.errorKind, 'invalid_json');
    const invalidParsed = JSON.parse(invalidJsonRes.output) as { body: string };
    assert.equal(
      invalidParsed.body.length,
      MCP_PLAYGROUND_MAX_PRETTY_CHARS - 1
    );
    assertNoLoneSurrogates(invalidParsed.body, 'digest invalid json body');

    // 4. Markdown branch
    const mdInput = `# Title\u2014${'m'.repeat(MCP_PLAYGROUND_MAX_PRETTY_CHARS - 9)}\uD83D🔥tail`;
    const mdRes = parseAiDigestInspectorResponse(mdInput, 200, 8, {
      format: 'markdown',
      locale: 'en',
      limit: 5,
      requestUrl: '/api/ai/digest?format=markdown&locale=en&limit=5',
    });
    assert.equal(mdRes.ok, true);
    const mdBody = assertCleanTruncated(
      mdRes.output,
      MCP_PLAYGROUND_MAX_PRETTY_CHARS,
      'digest markdown'
    );
    assert.equal(mdBody.startsWith('# Title-'), true);
    assert.equal(DASH_RE.test(mdBody), false);
  });

  it('parseMcpRpcResponse handles straddling emojis across all 4 branches', () => {
    // 1. Truncated branch (also sanitizes embedded lone surrogate)
    const truncatedInput = `${'z'.repeat(MCP_PLAYGROUND_MAX_PRETTY_CHARS - 1)}\uD83D🔥tail`;
    const truncatedRes = parseMcpRpcResponse(truncatedInput, 200, 15, {
      locale: 'en',
      toolName: 'search_verified_catalog',
      truncated: true,
      byteLength: truncatedInput.length,
    });
    assert.equal(truncatedRes.errorKind, 'too_large');
    const truncatedBody = assertCleanTruncated(
      truncatedRes.rawJson,
      MCP_PLAYGROUND_MAX_PRETTY_CHARS,
      'rpc truncated'
    );
    assert.equal(
      truncatedBody,
      'z'.repeat(MCP_PLAYGROUND_MAX_PRETTY_CHARS - 1)
    );

    // 2. Invalid JSON rawJson preview branch
    const invalidJsonInput = `bad:${'c'.repeat(MCP_PLAYGROUND_MAX_PRETTY_CHARS - 5)}\uDC00🔥tail`;
    const invalidJsonRes = parseMcpRpcResponse(invalidJsonInput, 500, 11, {
      locale: 'en',
      toolName: 'search_verified_catalog',
    });
    assert.equal(invalidJsonRes.errorKind, 'invalid_json');
    const invalidParsed = JSON.parse(invalidJsonRes.rawJson) as {
      body: string;
    };
    assert.equal(
      invalidParsed.body.length,
      MCP_PLAYGROUND_MAX_PRETTY_CHARS - 1
    );
    assertNoLoneSurrogates(invalidParsed.body, 'rpc invalid json body');

    // 3. Invalid JSON markdown preview capped at 1000 UTF-16 units
    const invalidMdInput = `bad:${'d'.repeat(995)}\uD83D🚀tail`;
    const invalidMdRes = parseMcpRpcResponse(invalidMdInput, 502, 7, {
      locale: 'en',
      toolName: 'search_verified_catalog',
    });
    assert.equal(invalidMdRes.errorKind, 'invalid_json');
    const codeMatch = invalidMdRes.markdown.match(/```\n([\s\S]*?)\n```/);
    assert.ok(codeMatch, 'expected fenced code preview in markdown');
    assert.equal(codeMatch[1]!.length, 999);
    assertNoLoneSurrogates(codeMatch[1]!, 'rpc invalid json markdown preview');

    // 4. Valid JSON pretty-print branch
    const prettyJsonInput = makeStraddlingJson(MCP_PLAYGROUND_MAX_PRETTY_CHARS);
    const prettyJsonRes = parseMcpRpcResponse(prettyJsonInput, 200, 14, {
      locale: 'en',
      toolName: 'search_verified_catalog',
    });
    assert.equal(prettyJsonRes.ok, true);
    assertCleanTruncated(
      prettyJsonRes.rawJson,
      MCP_PLAYGROUND_MAX_PRETTY_CHARS,
      'rpc valid json'
    );
  });

  it('safely formats rejected non-Error values in both network catch paths', async () => {
    const nullProto = Object.create(null);
    const nullProtoWithMsg = Object.create(null) as { message: string };
    nullProtoWithMsg.message = 'null-proto \u2014 fail\uD83D';
    const cases: Array<{
      name: string;
      rejection: unknown;
      expected: string;
    }> = [
      {
        name: 'Object.create(null)',
        rejection: nullProto,
        expected: 'Unknown error',
      },
      {
        name: 'Object.create(null) with message',
        rejection: nullProtoWithMsg,
        expected: 'null-proto - fail',
      },
      {
        name: 'throwing toString Proxy',
        rejection: makeThrowingToStringProxy(),
        expected: 'Unknown error',
      },
      {
        name: 'throwing message getter Proxy',
        rejection: makeThrowingMessageProxy(),
        expected: 'Unknown error',
      },
      {
        name: 'long Error with dashes, lone surrogate, and straddling emoji',
        rejection: new Error(`err\u2013${'e'.repeat(507)}\uD83D🔥tail`),
        expected: `err-${'e'.repeat(507)}`,
      },
    ];

    for (const testCase of cases) {
      const rejectFetch: typeof fetch = () =>
        Promise.reject(testCase.rejection);

      const rpcRes = await executeMcpPlaygroundCall({
        toolName: 'search_verified_catalog',
        args: { query: 'iphone' },
        locale: 'en',
        fetchImpl: rejectFetch,
      });
      assert.equal(rpcRes.errorKind, 'network_error', `rpc ${testCase.name}`);
      const rpcParsed = JSON.parse(rpcRes.rawJson) as { details: string };
      assert.equal(
        rpcParsed.details,
        testCase.expected,
        `rpc ${testCase.name}`
      );
      assertNoLoneSurrogates(rpcParsed.details, `rpc ${testCase.name}`);
      assert.equal(
        DASH_RE.test(rpcParsed.details),
        false,
        `rpc ${testCase.name}`
      );
      assert.ok(
        rpcRes.markdown.includes(testCase.expected),
        `rpc md ${testCase.name}`
      );

      const digestRes = await executeAiDigestInspectorCall({
        format: 'json',
        locale: 'en',
        limit: 5,
        uiLocale: 'en',
        fetchImpl: rejectFetch,
      });
      assert.equal(
        digestRes.errorKind,
        'network_error',
        `digest ${testCase.name}`
      );
      const digestParsed = JSON.parse(digestRes.output) as { details: string };
      assert.equal(
        digestParsed.details,
        testCase.expected,
        `digest ${testCase.name}`
      );
      assertNoLoneSurrogates(digestParsed.details, `digest ${testCase.name}`);
      assert.equal(
        DASH_RE.test(digestParsed.details),
        false,
        `digest ${testCase.name}`
      );
    }
  });

  it('contains no raw pretty-print slices, unguarded error coercion, or Unicode dashes', () => {
    const source = readFileSync(configPath, 'utf8');
    assert.equal(
      /\.slice\(\s*0\s*,\s*MCP_PLAYGROUND_MAX_PRETTY_CHARS\s*\)/.test(source),
      false,
      'raw .slice(0, MCP_PLAYGROUND_MAX_PRETTY_CHARS) found'
    );
    assert.equal(
      /safePreview\.slice\(\s*0\s*,\s*1000\s*\)/.test(source),
      false,
      'raw safePreview.slice(0, 1000) found'
    );
    assert.equal(
      /err instanceof Error \? err\.message : String\(err\)/.test(source),
      false,
      'unguarded err instanceof Error coercion found'
    );
    assert.equal(
      DASH_RE.test(source),
      false,
      'Unicode em/en-dash or HTML dash entity found'
    );
  });
});

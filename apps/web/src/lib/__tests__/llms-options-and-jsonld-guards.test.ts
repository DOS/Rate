import assert from 'node:assert/strict';
import {
  GET as getLlmsFullTxt,
  OPTIONS as optionsLlmsFullTxt,
  dynamic as llmsFullDynamic,
} from '../../app/llms-full.txt/route';
import {
  GET as getLlmsTxt,
  OPTIONS as optionsLlmsTxt,
  dynamic as llmsDynamic,
} from '../../app/llms.txt/route';
import { GET as getOpenSearchXml } from '../../app/opensearch.xml/route';
import JsonLd, { serializeJsonLd } from '../../components/seo/JsonLd';
import {
  MCP_DISCOVERY_CORS_HEADERS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
} from '../../server/rate/mcp';

async function testLlmsRoutes() {
  assert.equal(llmsDynamic, 'force-static');
  assert.equal(llmsFullDynamic, 'force-static');

  const expectedCorsEntries = Object.entries(MCP_DISCOVERY_CORS_HEADERS);
  assert.ok(
    expectedCorsEntries.length > 0,
    'MCP_DISCOVERY_CORS_HEADERS must define at least one header'
  );

  // 1. OPTIONS /llms.txt
  const llmsOptRes = await optionsLlmsTxt();
  assert.equal(llmsOptRes.status, 204);
  assert.equal(await llmsOptRes.text(), '');
  assert.equal(llmsOptRes.headers.get('x-content-type-options'), 'nosniff');
  for (const [key, value] of expectedCorsEntries) {
    assert.equal(
      llmsOptRes.headers.get(key.toLowerCase()),
      value,
      `OPTIONS /llms.txt must include CORS header ${key}`
    );
  }

  // 2. GET /llms.txt
  const llmsGetRes = await getLlmsTxt();
  assert.equal(llmsGetRes.status, 200);
  assert.equal(
    llmsGetRes.headers.get('content-type'),
    'text/plain; charset=utf-8'
  );
  assert.equal(
    llmsGetRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  assert.equal(llmsGetRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    llmsGetRes.headers.get('content-signal'),
    'ai-train=yes, search=yes, ai-input=yes'
  );
  assert.equal(
    llmsGetRes.headers.get('access-control-expose-headers'),
    'Content-Signal'
  );
  for (const [key, value] of expectedCorsEntries) {
    assert.equal(
      llmsGetRes.headers.get(key.toLowerCase()),
      value,
      `GET /llms.txt must include CORS header ${key}`
    );
  }
  assert.equal(await llmsGetRes.text(), buildRateLlmsTxt());

  // 3. OPTIONS /llms-full.txt
  const llmsFullOptRes = await optionsLlmsFullTxt();
  assert.equal(llmsFullOptRes.status, 204);
  assert.equal(await llmsFullOptRes.text(), '');
  assert.equal(llmsFullOptRes.headers.get('x-content-type-options'), 'nosniff');
  for (const [key, value] of expectedCorsEntries) {
    assert.equal(
      llmsFullOptRes.headers.get(key.toLowerCase()),
      value,
      `OPTIONS /llms-full.txt must include CORS header ${key}`
    );
  }

  // 4. GET /llms-full.txt
  const llmsFullGetRes = await getLlmsFullTxt();
  assert.equal(llmsFullGetRes.status, 200);
  assert.equal(
    llmsFullGetRes.headers.get('content-type'),
    'text/plain; charset=utf-8'
  );
  assert.equal(
    llmsFullGetRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  assert.equal(llmsFullGetRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    llmsFullGetRes.headers.get('content-signal'),
    'ai-train=yes, search=yes, ai-input=yes'
  );
  assert.equal(
    llmsFullGetRes.headers.get('access-control-expose-headers'),
    'Content-Signal'
  );
  for (const [key, value] of expectedCorsEntries) {
    assert.equal(
      llmsFullGetRes.headers.get(key.toLowerCase()),
      value,
      `GET /llms-full.txt must include CORS header ${key}`
    );
  }
  assert.equal(await llmsFullGetRes.text(), buildRateLlmsFullTxt());

  // 5. MCP_DISCOVERY_CORS_HEADERS and GET /opensearch.xml remain unchanged
  const corsHeaderKeysLower = Object.keys(MCP_DISCOVERY_CORS_HEADERS).map((k) =>
    k.toLowerCase()
  );
  assert.equal(corsHeaderKeysLower.includes('content-signal'), false);
  assert.equal(
    corsHeaderKeysLower.includes('access-control-expose-headers'),
    false
  );
  const openSearchRes = await getOpenSearchXml();
  assert.equal(openSearchRes.status, 200);
  assert.equal(openSearchRes.headers.get('content-signal'), null);
  assert.equal(
    openSearchRes.headers.get('access-control-expose-headers'),
    null
  );
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function testJsonLdGuards() {
  // 1. Lone high surrogate, lone low surrogate, and reversed pair are stripped
  const highSurrogate = String.fromCharCode(0xd800);
  const lowSurrogate = String.fromCharCode(0xdc00);
  const validEmoji = String.fromCharCode(0xd83d, 0xde00);

  const loneHighOut = serializeJsonLd({ text: `before${highSurrogate}after` });
  assert.equal(loneHighOut, '{"text":"beforeafter"}');
  assert.equal(hasLoneSurrogate(loneHighOut), false);
  assert.deepEqual(JSON.parse(loneHighOut), { text: 'beforeafter' });

  const loneLowOut = serializeJsonLd({ text: `before${lowSurrogate}after` });
  assert.equal(loneLowOut, '{"text":"beforeafter"}');
  assert.equal(hasLoneSurrogate(loneLowOut), false);
  assert.deepEqual(JSON.parse(loneLowOut), { text: 'beforeafter' });

  const reversedPairOut = serializeJsonLd({
    text: `x${lowSurrogate}${highSurrogate}y`,
  });
  assert.equal(reversedPairOut, '{"text":"xy"}');
  assert.equal(hasLoneSurrogate(reversedPairOut), false);
  assert.deepEqual(JSON.parse(reversedPairOut), { text: 'xy' });

  // Lone surrogate inside object keys is also stripped
  const keyWithSurrogate = `field${highSurrogate}Name`;
  const loneKeyOut = serializeJsonLd({
    [keyWithSurrogate]: `val${lowSurrogate}`,
  });
  assert.equal(loneKeyOut, '{"fieldName":"val"}');
  assert.equal(hasLoneSurrogate(loneKeyOut), false);
  assert.deepEqual(JSON.parse(loneKeyOut), { fieldName: 'val' });

  // Literal ASCII backslash-u-d800 string is preserved intact
  const literalEscapeOut = serializeJsonLd({ text: '\\ud800' });
  assert.deepEqual(JSON.parse(literalEscapeOut), { text: '\\ud800' });

  // 2. Valid non-BMP surrogate pairs (emoji) are preserved
  const emojiPayload = {
    name: `Rate ${validEmoji} Review`,
    mixed: `${highSurrogate}${validEmoji}${lowSurrogate}`,
  };
  const emojiOut = serializeJsonLd(emojiPayload);
  assert.equal(hasLoneSurrogate(emojiOut), false);
  assert.deepEqual(JSON.parse(emojiOut), {
    name: `Rate ${validEmoji} Review`,
    mixed: validEmoji,
  });

  // 3. XSS script breakout and Unicode line/paragraph separator escaping
  const lineSep = String.fromCharCode(0x2028);
  const paraSep = String.fromCharCode(0x2029);
  const xssOut = serializeJsonLd({
    title: `<script>alert("x")</script> & a${lineSep}b${paraSep}c`,
  });
  assert.equal(xssOut.includes('<'), false);
  assert.equal(xssOut.includes('>'), false);
  assert.equal(xssOut.includes('&'), false);
  assert.equal(xssOut.includes(lineSep), false);
  assert.equal(xssOut.includes(paraSep), false);
  assert.ok(xssOut.includes('\\u003cscript\\u003e'));
  assert.ok(xssOut.includes('\\u003c/script\\u003e'));
  assert.ok(xssOut.includes('\\u0026'));
  assert.ok(xssOut.includes('\\u2028'));
  assert.ok(xssOut.includes('\\u2029'));
  assert.deepEqual(JSON.parse(xssOut), {
    title: `<script>alert("x")</script> & a${lineSep}b${paraSep}c`,
  });

  // 4. Cyclic, revoked Proxy, throwing getter, BigInt, and undefined resilience
  const cyclic: Record<string, unknown> = { name: 'loop' };
  cyclic.self = cyclic;
  assert.equal(serializeJsonLd(cyclic), 'null');

  const { proxy: revokedProxy, revoke } = Proxy.revocable({ a: 1 }, {});
  revoke();
  assert.equal(serializeJsonLd(revokedProxy), 'null');

  const throwingGetter = Object.defineProperty({}, 'boom', {
    enumerable: true,
    get() {
      throw new Error('getter exploded');
    },
  });
  assert.equal(serializeJsonLd(throwingGetter), 'null');

  assert.equal(serializeJsonLd({ count: BigInt(42) }), 'null');
  assert.equal(serializeJsonLd(undefined), 'null');

  // 5. JsonLd React component renders serialized output into script tag
  const element = JsonLd({
    data: { name: `Safe${highSurrogate}${validEmoji}</script>` },
  });
  assert.equal(element.type, 'script');
  assert.equal(element.props.type, 'application/ld+json');
  assert.equal(
    element.props.dangerouslySetInnerHTML.__html,
    `{"name":"Safe${validEmoji}\\u003c/script\\u003e"}`
  );
}

async function main() {
  await testLlmsRoutes();
  testJsonLdGuards();
  console.warn('  ✅ llms-options-and-jsonld-guards suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

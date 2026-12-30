import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const mcpClientPath = join(webSrcDir, 'components/mcp/McpPlaygroundClient.tsx');
const productScssPath = join(webSrcDir, 'app/style/scss/_product.scss');

type SyntheticKeyEvent = {
  key: string;
  keyCode?: number;
  nativeEvent: {
    isComposing: boolean;
  };
  preventDefault: () => void;
};

function extractResourceCompletionKeyDownHandler(
  src: string
): (
  event: SyntheticKeyEvent,
  handleRequestResourceCompletion: () => void
) => void {
  const inputAnchor = 'id={resourceCompletionQueryId}';
  const inputStart = src.indexOf(inputAnchor);
  assert.notEqual(
    inputStart,
    -1,
    'expected resourceCompletionQueryId input in McpPlaygroundClient.tsx'
  );

  const inputEnd = src.indexOf('/>', inputStart);
  assert.notEqual(inputEnd, -1, 'expected closing /> for input element');
  const inputBlock = src.slice(inputStart, inputEnd);

  const match = inputBlock.match(
    /onKeyDown=\{\(event\)\s*=>\s*\{([\s\S]*?)\n\s{28}\}\}/
  );
  assert.ok(
    match?.[1],
    'expected inline onKeyDown handler on resourceCompletionQueryId input'
  );

  return new Function('event', 'handleRequestResourceCompletion', match[1]) as (
    event: SyntheticKeyEvent,
    handleRequestResourceCompletion: () => void
  ) => void;
}

describe('DOS/Rate#6923 MWG scrollbar-width and IME Enter guard', () => {
  it('guards resource completion Enter keydown against IME composition', () => {
    const clientSrc = readFileSync(mcpClientPath, 'utf8');
    const handler = extractResourceCompletionKeyDownHandler(clientSrc);

    const runCase = (key: string, isComposing: boolean, keyCode?: number) => {
      let submitted = 0;
      let prevented = 0;
      handler(
        {
          key,
          keyCode,
          nativeEvent: { isComposing },
          preventDefault: () => {
            prevented += 1;
          },
        },
        () => {
          submitted += 1;
        }
      );
      return { submitted, prevented };
    };

    assert.deepEqual(
      runCase('Enter', true, 13),
      { submitted: 0, prevented: 0 },
      'Enter with nativeEvent.isComposing=true must not submit'
    );
    assert.deepEqual(
      runCase('Enter', false, 229),
      { submitted: 0, prevented: 0 },
      'Enter with keyCode=229 (Safari IME confirmation) must not submit'
    );
    assert.deepEqual(
      runCase('Enter', false, 13),
      { submitted: 1, prevented: 1 },
      'Regular Enter must prevent default and trigger resource completion'
    );
    assert.deepEqual(
      runCase('ArrowDown', false, 40),
      { submitted: 0, prevented: 0 },
      'Non-Enter key must not submit or prevent default'
    );
  });

  it('uses standard scrollbar-width: none on .rt-jnav with @supports fallback', () => {
    const scss = readFileSync(productScssPath, 'utf8');

    assert.match(
      scss,
      /\.rt-jnav\s*\{\s*scrollbar-width:\s*none;\s*\}/,
      '.rt-jnav must declare standard scrollbar-width: none'
    );
    assert.match(
      scss,
      /@supports\s+not\s*\(scrollbar-width:\s*none\)\s*\{\s*\.rt-jnav::-webkit-scrollbar\s*\{\s*display:\s*none;\s*\}\s*\}/,
      '.rt-jnav::-webkit-scrollbar must be wrapped in @supports not (scrollbar-width: none)'
    );
  });
});

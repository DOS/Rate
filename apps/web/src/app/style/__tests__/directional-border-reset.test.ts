import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const tailwindCssPath = path.resolve(testDir, '../tailwind.css');
const dealsWorkspacePath = path.resolve(
  testDir,
  '../../../components/deals/DealFinderWorkspace.tsx'
);

function run(): void {
  const tailwindCss = readFileSync(tailwindCssPath, 'utf8');

  // 1. Layer order keeps bootstrap-reboot below components and utilities.
  assert.match(
    tailwindCss,
    /@layer\s+theme,\s*bootstrap-reboot,\s*components,\s*utilities;/,
    'tailwind.css must declare @layer bootstrap-reboot below components and utilities'
  );

  // 2. Default border-width is reset to 0 inside @layer bootstrap-reboot so
  //    directional border utilities (border-b-[1px] border-solid, etc.) do not
  //    inherit CSS medium (~3px) borders on the remaining 3 sides.
  const rebootBlockMatch = tailwindCss.match(
    /@layer\s+bootstrap-reboot\s*\{([\s\S]*?)\n\}/
  );
  assert.ok(
    rebootBlockMatch && rebootBlockMatch[1],
    'tailwind.css must include a @layer bootstrap-reboot block'
  );
  const rebootBody = rebootBlockMatch[1];

  assert.match(
    rebootBody,
    /\*,\s*\*::before,\s*\*::after\s*\{[\s\S]*?border-width:\s*0;[\s\S]*?\}/,
    '@layer bootstrap-reboot must reset border-width: 0 on *, *::before, *::after'
  );

  // 3. Do NOT set border-style: solid globally in the reset (only border-width: 0).
  assert.equal(
    /border-style\s*:\s*solid/i.test(rebootBody),
    false,
    '@layer bootstrap-reboot must not set border-style: solid globally'
  );

  // 4. Zero em-dash or en-dash characters in tailwind.css.
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(tailwindCss),
    false,
    'tailwind.css must not contain em-dash or en-dash characters'
  );

  // 5. Confirm /deals filter toolbar directional divider exists and is protected.
  const dealsSrc = readFileSync(dealsWorkspacePath, 'utf8');
  assert.match(
    dealsSrc,
    /border-b-\[1px\]\s+border-solid\s+border-border-subtle/,
    'DealFinderWorkspace filter toolbar directional divider must be covered by the reset'
  );

  console.warn(
    '  ✅ directional-border-reset guard suite passed (DOS/Rate#3532)'
  );
}

run();

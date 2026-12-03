/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveExtensionMasterDisplayName } from './i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function testResolveExtensionMasterDisplayName(): void {
  assert.equal(resolveExtensionMasterDisplayName(null), '');
  assert.equal(resolveExtensionMasterDisplayName(undefined), '');
  assert.equal(resolveExtensionMasterDisplayName({}), '');
  assert.equal(
    resolveExtensionMasterDisplayName({ name: '   ', display_name: '   ' }),
    ''
  );
  assert.equal(
    resolveExtensionMasterDisplayName({
      name: 'Dien thoai Apple iPhone 16',
      display_name: '  Apple iPhone 16  ',
    }),
    'Apple iPhone 16'
  );
  assert.equal(
    resolveExtensionMasterDisplayName({
      name: '  Dien thoai Apple iPhone 16  ',
      display_name: '   ',
    }),
    'Dien thoai Apple iPhone 16'
  );
  assert.equal(
    resolveExtensionMasterDisplayName({
      name: 'Samsung Galaxy S25',
      display_name: null,
    }),
    'Samsung Galaxy S25'
  );
  assert.equal(
    resolveExtensionMasterDisplayName({
      name: null,
      display_name: 'Sony WH-1000XM5',
    }),
    'Sony WH-1000XM5'
  );
}

function testSourceContracts(): void {
  const typesSource = fs.readFileSync(
    path.resolve(__dirname, 'types.ts'),
    'utf8'
  );
  assert.match(typesSource, /display_name\?:\s*string;/);

  const workerSource = fs.readFileSync(
    path.resolve(__dirname, 'background/service-worker.ts'),
    'utf8'
  );
  const i18nSource = fs.readFileSync(
    path.resolve(__dirname, 'i18n.ts'),
    'utf8'
  );
  const sidepanelSource = fs.readFileSync(
    path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
    'utf8'
  );
  const panelViewSource = fs.readFileSync(
    path.resolve(__dirname, 'sidepanel/panel-view.ts'),
    'utf8'
  );
  const contentScriptSource = fs.readFileSync(
    path.resolve(__dirname, 'content/content-script.ts'),
    'utf8'
  );

  // Privacy guard (#1175 / #1326): extension lookup must not forward a locale query param.
  for (const [label, source] of [
    ['service-worker.ts', workerSource],
    ['types.ts', typesSource],
    ['i18n.ts', i18nSource],
    ['sidepanel.ts', sidepanelSource],
  ] as const) {
    assert.equal(
      /params\.set\(\s*['"]locale['"]/.test(source),
      false,
      `${label} must not set a locale query param`
    );
  }

  assert.ok(
    sidepanelSource.includes('resolveExtensionMasterDisplayName(master)')
  );
  assert.equal(
    /master\??\.name\b/.test(sidepanelSource),
    false,
    'sidepanel.ts must not render raw master.name directly'
  );
  assert.equal(
    /master(?:Product)?\??\.name\b/.test(panelViewSource),
    false,
    'panel-view.ts must not render raw master.name directly'
  );
  assert.equal(
    /master(?:Product)?\??\.name\b/.test(contentScriptSource),
    false,
    'content-script.ts must not render raw master.name directly'
  );

  const ownSource = fs.readFileSync(
    path.resolve(__dirname, 'extension-display-name.test.ts'),
    'utf8'
  );
  assert.equal(
    /[\u2013\u2014]/.test(ownSource),
    false,
    'test file must not contain en-dashes or em-dashes'
  );
}

testResolveExtensionMasterDisplayName();
testSourceContracts();
process.stdout.write('All extension-display-name tests passed (2 groups).\n');

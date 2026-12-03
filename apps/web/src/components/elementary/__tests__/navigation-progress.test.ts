import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

async function loadNavigationProgress() {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = { bar: 'bar' };
    };
  }
  return import('../NavigationProgress');
}

const BASE_URL = 'https://rate.vn/smartphones';

describe('leavesCurrentPage', () => {
  test('returns true for internal route changes and query changes', async () => {
    const { leavesCurrentPage } = await loadNavigationProgress();
    assert.equal(leavesCurrentPage('/compare/a-vs-b', BASE_URL), true);
    assert.equal(
      leavesCurrentPage('/smartphones/iphone-16-pro-max-256gb', BASE_URL),
      true
    );
    assert.equal(leavesCurrentPage('/smartphones?q=Galaxy', BASE_URL), true);
    assert.equal(
      leavesCurrentPage('?page=2', 'https://rate.vn/smartphones?page=1'),
      true
    );
  });

  test('returns false for same URL and hash-only links', async () => {
    const { leavesCurrentPage } = await loadNavigationProgress();
    assert.equal(leavesCurrentPage('/smartphones', BASE_URL), false);
    assert.equal(leavesCurrentPage(BASE_URL, BASE_URL), false);
    assert.equal(
      leavesCurrentPage(
        'https://rate.vn/smartphones?q=Galaxy',
        'https://rate.vn/smartphones?q=Galaxy'
      ),
      false
    );
    assert.equal(leavesCurrentPage('#specs', BASE_URL), false);
    assert.equal(leavesCurrentPage('/smartphones#top', BASE_URL), false);
  });

  test('returns false for external origins, malformed URLs, and empty hrefs', async () => {
    const { leavesCurrentPage } = await loadNavigationProgress();
    assert.equal(leavesCurrentPage('https://example.com/', BASE_URL), false);
    assert.equal(leavesCurrentPage('https://shopee.vn/item', BASE_URL), false);
    assert.equal(leavesCurrentPage('http://[::1', BASE_URL), false);
    assert.equal(leavesCurrentPage('', BASE_URL), false);
    assert.equal(leavesCurrentPage('   ', BASE_URL), false);
  });
});

describe('NavigationProgress readiness attribute', () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: Document }).document;
    } else {
      (globalThis as { document: Document }).document = originalDocument;
    }
    if (originalWindow === undefined) {
      delete (globalThis as { window?: Window }).window;
    } else {
      (globalThis as { window: Window }).window = originalWindow;
    }
  });

  test('exports canonical data-nav-progress-ready attribute name', async () => {
    const { NAV_PROGRESS_READY_ATTR } = await loadNavigationProgress();
    assert.equal(NAV_PROGRESS_READY_ATTR, 'data-nav-progress-ready');
  });

  test('sets dataset.navProgressReady after listeners attach and deletes it on cleanup', async () => {
    const { attachNavigationProgressListeners } =
      await loadNavigationProgress();
    const events: string[] = [];
    const docListeners = new Map<
      string,
      Array<{ listener: EventListenerOrEventListenerObject; capture: boolean }>
    >();
    const winListeners = new Map<string, Array<(event?: unknown) => void>>();
    const rawDataset: Record<string, string> = {};

    const dataset = new Proxy(rawDataset, {
      set(target, prop, value) {
        if (prop === 'navProgressReady') {
          events.push(`set:${String(value)}`);
        }
        target[String(prop)] = String(value);
        return true;
      },
      deleteProperty(target, prop) {
        if (prop === 'navProgressReady') {
          events.push('delete');
        }
        delete target[String(prop)];
        return true;
      },
    });

    (globalThis as unknown as { document: unknown }).document = {
      documentElement: { dataset },
      addEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions
      ) {
        const capture =
          typeof options === 'boolean' ? options : Boolean(options?.capture);
        events.push(`doc:add:${type}:${capture}`);
        const list = docListeners.get(type) ?? [];
        list.push({ listener, capture });
        docListeners.set(type, list);
      },
      removeEventListener(
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | EventListenerOptions
      ) {
        const capture =
          typeof options === 'boolean' ? options : Boolean(options?.capture);
        events.push(`doc:remove:${type}:${capture}`);
        const list = (docListeners.get(type) ?? []).filter(
          (entry) => entry.listener !== listener || entry.capture !== capture
        );
        docListeners.set(type, list);
      },
    };

    (globalThis as unknown as { window: unknown }).window = {
      addEventListener(type: string, listener: (event?: unknown) => void) {
        events.push(`win:add:${type}`);
        const list = winListeners.get(type) ?? [];
        list.push(listener);
        winListeners.set(type, list);
      },
      removeEventListener(type: string, listener: (event?: unknown) => void) {
        events.push(`win:remove:${type}`);
        const list = (winListeners.get(type) ?? []).filter(
          (entry) => entry !== listener
        );
        winListeners.set(type, list);
      },
    };

    const states: boolean[] = [];
    const cleanup = attachNavigationProgressListeners((active) => {
      states.push(active);
    });

    assert.equal(rawDataset.navProgressReady, '1');
    assert.deepEqual(events, [
      'doc:add:click:true',
      'win:add:rate:navigation-start',
      'win:add:pageshow',
      'set:1',
    ]);

    const startHandler = winListeners.get('rate:navigation-start')?.[0];
    assert.equal(typeof startHandler, 'function');
    startHandler?.();
    assert.deepEqual(states, [true]);

    const pageShowHandler = winListeners.get('pageshow')?.[0];
    assert.equal(typeof pageShowHandler, 'function');
    pageShowHandler?.({ persisted: true });
    assert.deepEqual(states, [true, false]);

    cleanup();

    assert.equal('navProgressReady' in rawDataset, false);
    assert.equal(rawDataset.navProgressReady, undefined);
    assert.equal(docListeners.get('click')?.length ?? 0, 0);
    assert.equal(winListeners.get('rate:navigation-start')?.length ?? 0, 0);
    assert.equal(winListeners.get('pageshow')?.length ?? 0, 0);
    assert.deepEqual(events.slice(-4), [
      'doc:remove:click:true',
      'win:remove:rate:navigation-start',
      'win:remove:pageshow',
      'delete',
    ]);
  });

  test('component wires effect cleanup and E2E waits on readiness attribute without networkidle', () => {
    const componentSource = fs.readFileSync(
      path.join(__dirname, '../NavigationProgress.tsx'),
      'utf8'
    );
    assert.match(
      componentSource,
      /useEffect\(\(\) => attachNavigationProgressListeners\(setActive\), \[\]\)/
    );

    const e2eSource = fs.readFileSync(
      path.join(__dirname, '../../../../e2e/navigation.spec.ts'),
      'utf8'
    );
    assert.match(
      e2eSource,
      /toHaveAttribute\(\s*'data-nav-progress-ready',\s*'1'\s*\)/
    );
    assert.equal(
      e2eSource.match(/await waitForNavigationProgressReady\(page\);/g)
        ?.length ?? 0,
      3
    );
    assert.doesNotMatch(e2eSource, /waitForLoadState\(\s*'networkidle'\s*\)/);
  });
});

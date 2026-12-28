import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  advanceDisplayedResponseIdentity,
  applyPlaygroundResponseCopyFeedback,
  clearPlaygroundAnnouncementPending,
  clearPlaygroundTimer,
  copyPlaygroundTextSafe,
  createPlaygroundAnnouncementState,
  type PlaygroundAnnouncementState,
} from '@/components/developers/ApiPlaygroundClient';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../..');

const playgroundSrc = fs.readFileSync(
  path.join(webRoot, 'src/components/developers/ApiPlaygroundClient.tsx'),
  'utf8'
);

const catalogs = Object.fromEntries(
  (['vi', 'en'] as const).map((locale) => [
    locale,
    JSON.parse(
      fs.readFileSync(path.join(webRoot, `locales/${locale}.json`), 'utf8')
    ) as { developers: Record<string, string> },
  ])
);

function createCopyHarness() {
  const requestSeqRef = { current: 1 };
  const displayedResponseIdRef = { current: 1 };
  const mountedRef = { current: true };
  const copiedResponseTimerRef: {
    current: ReturnType<typeof setTimeout> | null;
  } = { current: null };
  const liveAnnouncementTimerRef: {
    current: ReturnType<typeof setTimeout> | null;
  } = { current: null };
  const liveAnnouncementStateRef: { current: PlaygroundAnnouncementState } = {
    current: createPlaygroundAnnouncementState(),
  };

  let copiedResponse = false;
  const copiedHistory: boolean[] = [];
  let liveAnnouncement = '';
  const announcements: string[] = [];

  const setCopiedResponse = (next: boolean) => {
    copiedResponse = next;
    copiedHistory.push(next);
  };
  const setLiveAnnouncement = (next: string) => {
    liveAnnouncement = next;
    announcements.push(next);
  };

  const cleanup = () => {
    clearPlaygroundTimer(copiedResponseTimerRef);
    clearPlaygroundTimer(liveAnnouncementTimerRef);
    clearPlaygroundAnnouncementPending(liveAnnouncementStateRef);
  };

  return {
    requestSeqRef,
    displayedResponseIdRef,
    mountedRef,
    copiedResponseTimerRef,
    liveAnnouncementTimerRef,
    liveAnnouncementStateRef,
    getCopiedResponse: () => copiedResponse,
    copiedHistory,
    getLiveAnnouncement: () => liveAnnouncement,
    announcements,
    setCopiedResponse,
    setLiveAnnouncement,
    cleanup,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('ApiPlaygroundClient Wave 200 displayed-response copy identity (#6128)', () => {
  test('allows copying the displayed JSON response while a new Markdown request is still in flight, then clears badge when Markdown arrives', async () => {
    const devEn = catalogs.en!.developers;
    const h = createCopyHarness();
    try {
      // Simulate a new Markdown request starting (requestSeqRef advances, displayedResponseIdRef stays on JSON).
      h.requestSeqRef.current += 1;

      const deferredWrite = createDeferred<void>();
      const copyResponseId = h.displayedResponseIdRef.current;
      const copyPromise = copyPlaygroundTextSafe('{"items":[]}', {
        writeText: () => deferredWrite.promise,
      });

      deferredWrite.resolve();
      const ok = await copyPromise;
      const applied = applyPlaygroundResponseCopyFeedback({
        ok,
        copyResponseId,
        displayedResponseIdRef: h.displayedResponseIdRef,
        mountedRef: h.mountedRef,
        copiedResponseTimerRef: h.copiedResponseTimerRef,
        setCopiedResponse: h.setCopiedResponse,
        liveAnnouncementTimerRef: h.liveAnnouncementTimerRef,
        liveAnnouncementStateRef: h.liveAnnouncementStateRef,
        setLiveAnnouncement: h.setLiveAnnouncement,
        announcement: devEn.pgCopyJsonDone!,
        feedbackDurationMs: 5_000,
      });

      assert.equal(applied, true);
      assert.equal(h.getCopiedResponse(), true);
      assert.equal(h.getLiveAnnouncement(), devEn.pgCopyJsonDone);
      assert.notEqual(h.copiedResponseTimerRef.current, null);

      // Now the in-flight Markdown response completes and replaces the displayed response.
      const nextId = advanceDisplayedResponseIdentity({
        displayedResponseIdRef: h.displayedResponseIdRef,
        copiedResponseTimerRef: h.copiedResponseTimerRef,
        setCopiedResponse: h.setCopiedResponse,
      });

      assert.equal(nextId, 2);
      assert.equal(h.displayedResponseIdRef.current, 2);
      assert.equal(h.copiedResponseTimerRef.current, null);
      assert.equal(h.getCopiedResponse(), false);
    } finally {
      h.cleanup();
    }
  });

  test('suppresses stale JSON copy feedback and announcement when a Markdown response replaces it before clipboard resolves', async () => {
    const devEn = catalogs.en!.developers;
    const h = createCopyHarness();
    try {
      const deferredWrite = createDeferred<void>();
      const copyResponseId = h.displayedResponseIdRef.current;
      const copyPromise = copyPlaygroundTextSafe('{"items":[]}', {
        writeText: () => deferredWrite.promise,
      });

      // Markdown response completes while clipboard write is still pending.
      advanceDisplayedResponseIdentity({
        displayedResponseIdRef: h.displayedResponseIdRef,
        copiedResponseTimerRef: h.copiedResponseTimerRef,
        setCopiedResponse: h.setCopiedResponse,
      });

      deferredWrite.resolve();
      const ok = await copyPromise;
      const applied = applyPlaygroundResponseCopyFeedback({
        ok,
        copyResponseId,
        displayedResponseIdRef: h.displayedResponseIdRef,
        mountedRef: h.mountedRef,
        copiedResponseTimerRef: h.copiedResponseTimerRef,
        setCopiedResponse: h.setCopiedResponse,
        liveAnnouncementTimerRef: h.liveAnnouncementTimerRef,
        liveAnnouncementStateRef: h.liveAnnouncementStateRef,
        setLiveAnnouncement: h.setLiveAnnouncement,
        announcement: devEn.pgCopyJsonDone!,
        feedbackDurationMs: 5_000,
      });

      assert.equal(ok, true);
      assert.equal(applied, false);
      assert.equal(h.getCopiedResponse(), false);
      assert.equal(h.copiedResponseTimerRef.current, null);
      assert.deepEqual(h.announcements, []);
    } finally {
      h.cleanup();
    }
  });

  test('suppresses stale copy feedback on preset switch, unmount, and clipboard failure', async () => {
    for (const locale of ['en', 'vi'] as const) {
      const dev = catalogs[locale]!.developers;

      // Preset switch clears timer/badge and invalidates in-flight copy.
      const presetHarness = createCopyHarness();
      try {
        const activeCopyId = presetHarness.displayedResponseIdRef.current;
        advanceDisplayedResponseIdentity({
          displayedResponseIdRef: presetHarness.displayedResponseIdRef,
          copiedResponseTimerRef: presetHarness.copiedResponseTimerRef,
          setCopiedResponse: presetHarness.setCopiedResponse,
        });
        const presetApplied = applyPlaygroundResponseCopyFeedback({
          ok: true,
          copyResponseId: activeCopyId,
          displayedResponseIdRef: presetHarness.displayedResponseIdRef,
          mountedRef: presetHarness.mountedRef,
          copiedResponseTimerRef: presetHarness.copiedResponseTimerRef,
          setCopiedResponse: presetHarness.setCopiedResponse,
          liveAnnouncementTimerRef: presetHarness.liveAnnouncementTimerRef,
          liveAnnouncementStateRef: presetHarness.liveAnnouncementStateRef,
          setLiveAnnouncement: presetHarness.setLiveAnnouncement,
          announcement: dev.pgCopyMarkdownDone!,
        });
        assert.equal(presetApplied, false);
        assert.equal(presetHarness.getCopiedResponse(), false);
        assert.deepEqual(presetHarness.announcements, []);
      } finally {
        presetHarness.cleanup();
      }

      // Unmount suppresses feedback even when response identity matches.
      const unmountHarness = createCopyHarness();
      try {
        unmountHarness.mountedRef.current = false;
        const unmountApplied = applyPlaygroundResponseCopyFeedback({
          ok: true,
          copyResponseId: unmountHarness.displayedResponseIdRef.current,
          displayedResponseIdRef: unmountHarness.displayedResponseIdRef,
          mountedRef: unmountHarness.mountedRef,
          copiedResponseTimerRef: unmountHarness.copiedResponseTimerRef,
          setCopiedResponse: unmountHarness.setCopiedResponse,
          liveAnnouncementTimerRef: unmountHarness.liveAnnouncementTimerRef,
          liveAnnouncementStateRef: unmountHarness.liveAnnouncementStateRef,
          setLiveAnnouncement: unmountHarness.setLiveAnnouncement,
          announcement: dev.pgCopyMarkdownDone!,
        });
        assert.equal(unmountApplied, false);
        assert.equal(unmountHarness.getCopiedResponse(), false);
        assert.deepEqual(unmountHarness.announcements, []);
      } finally {
        unmountHarness.cleanup();
      }

      // Failed clipboard write does not flip badge or announce.
      const failHarness = createCopyHarness();
      try {
        const failApplied = applyPlaygroundResponseCopyFeedback({
          ok: false,
          copyResponseId: failHarness.displayedResponseIdRef.current,
          displayedResponseIdRef: failHarness.displayedResponseIdRef,
          mountedRef: failHarness.mountedRef,
          copiedResponseTimerRef: failHarness.copiedResponseTimerRef,
          setCopiedResponse: failHarness.setCopiedResponse,
          liveAnnouncementTimerRef: failHarness.liveAnnouncementTimerRef,
          liveAnnouncementStateRef: failHarness.liveAnnouncementStateRef,
          setLiveAnnouncement: failHarness.setLiveAnnouncement,
          announcement: dev.pgCopyJsonDone!,
        });
        assert.equal(failApplied, false);
        assert.equal(failHarness.getCopiedResponse(), false);
        assert.deepEqual(failHarness.announcements, []);
      } finally {
        failHarness.cleanup();
      }
    }
  });

  test('preserves Markdown copy announcement and resets when replaced by a JSON response', () => {
    for (const locale of ['en', 'vi'] as const) {
      const dev = catalogs[locale]!.developers;
      const h = createCopyHarness();
      try {
        const applied = applyPlaygroundResponseCopyFeedback({
          ok: true,
          copyResponseId: h.displayedResponseIdRef.current,
          displayedResponseIdRef: h.displayedResponseIdRef,
          mountedRef: h.mountedRef,
          copiedResponseTimerRef: h.copiedResponseTimerRef,
          setCopiedResponse: h.setCopiedResponse,
          liveAnnouncementTimerRef: h.liveAnnouncementTimerRef,
          liveAnnouncementStateRef: h.liveAnnouncementStateRef,
          setLiveAnnouncement: h.setLiveAnnouncement,
          announcement: dev.pgCopyMarkdownDone!,
          feedbackDurationMs: 5_000,
        });
        assert.equal(applied, true);
        assert.equal(h.getCopiedResponse(), true);
        assert.equal(h.getLiveAnnouncement(), dev.pgCopyMarkdownDone);

        advanceDisplayedResponseIdentity({
          displayedResponseIdRef: h.displayedResponseIdRef,
          copiedResponseTimerRef: h.copiedResponseTimerRef,
          setCopiedResponse: h.setCopiedResponse,
        });
        assert.equal(h.getCopiedResponse(), false);
        assert.equal(h.copiedResponseTimerRef.current, null);
      } finally {
        h.cleanup();
      }
    }
  });

  test('wires displayedResponseIdRef across all acceptedResponse transitions and handleCopyResponseJson with clean copy', () => {
    assert.match(
      playgroundSrc,
      /const displayedResponseIdRef = useRef<number>\(0\);/,
      'component must track a monotonic displayedResponseIdRef'
    );
    assert.match(
      playgroundSrc,
      /const applyAcceptedResponse = useCallback\(\s*\(nextState: PlaygroundAcceptedResponseState\) => \{\s*const nextResponseId = advanceDisplayedResponseIdentity\(\{\s*displayedResponseIdRef,\s*copiedResponseTimerRef,\s*setCopiedResponse,\s*\}\);\s*setAcceptedResponseState\(\{\s*displayedResponseId: nextResponseId,\s*acceptedResponse: nextState,\s*\}\);\s*\},\s*\[\]\s*\);/,
      'applyAcceptedResponse must advance displayedResponseIdRef, clear copiedResponse timer/badge, and commit matching displayedResponseId with nextState'
    );
    const componentMarker = 'export default function ApiPlaygroundClient';
    const componentStart = playgroundSrc.indexOf(componentMarker);
    assert.ok(componentStart >= 0, 'ApiPlaygroundClient component must exist');
    const componentSrc = playgroundSrc.slice(componentStart);
    const rawSetAcceptedMatches =
      componentSrc.match(/\bsetAcceptedResponseState\(/g) ?? [];
    assert.equal(
      rawSetAcceptedMatches.length,
      1,
      'only applyAcceptedResponse should call raw setAcceptedResponseState inside ApiPlaygroundClient'
    );
    assert.match(
      playgroundSrc,
      /const handleCopyResponseJson = async \(\) => \{\s*if \(responseJson === null\) return;\s*const copyResponseId = displayedResponseId;\s*const copyIsMarkdown = isMarkdownResponse;\s*const ok = await copyPlaygroundTextSafe\(responseJson\);\s*const msg = copyIsMarkdown \? t\('pgCopyMarkdownDone'\) : t\('pgCopyJsonDone'\);\s*applyPlaygroundResponseCopyFeedback\(\{\s*ok,\s*copyResponseId,\s*displayedResponseIdRef,\s*mountedRef,/,
      'handleCopyResponseJson must bind copy feedback to the rendered displayedResponseId independently of requestSeqRef'
    );
    assert.doesNotMatch(
      playgroundSrc,
      /[\u2013\u2014]|&[mn]dash;/i,
      'ApiPlaygroundClient must not contain Unicode em/en-dashes'
    );
    assert.doesNotMatch(
      fs.readFileSync(fileURLToPath(import.meta.url), 'utf8'),
      /[\u2013\u2014]|&[mn]dash;/i,
      'test file must not contain Unicode em/en-dashes'
    );
  });
});

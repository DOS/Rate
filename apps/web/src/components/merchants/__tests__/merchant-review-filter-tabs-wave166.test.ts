import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '@/lib/client-guards';
import MerchantReviewFilterTabs, {
  DEFAULT_MERCHANT_REVIEW_LIST_ID,
  MAX_MERCHANT_REVIEW_LABEL_LENGTH,
  MAX_MERCHANT_REVIEW_LIST_ID_LENGTH,
  applyMerchantReviewDomFilter,
  clampMerchantReviewTabIndex,
  focusSafeMerchantReviewTab,
  handleMerchantReviewTabKeyDown,
  normalizeMerchantReviewCount,
  normalizeMerchantReviewCounts,
  normalizeMerchantReviewFilterKey,
  normalizeMerchantReviewLabels,
  parseMerchantReviewNodeStar,
  resolveMerchantReviewTabKeyNavigation,
  sanitizeMerchantReviewLabel,
  sanitizeMerchantReviewListId,
  type MerchantReviewDocumentLike,
  type MerchantReviewListElementLike,
  type MerchantReviewNodeLike,
} from '../MerchantReviewFilterTabs';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'MerchantReviewFilterTabs.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function renderWithZeroConsoleErrors(element: React.ReactElement): string {
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
    origError(...args);
  };
  try {
    return renderToStaticMarkup(element);
  } finally {
    console.error = origError;
    assert.equal(
      errors.length,
      0,
      `Expected zero console.error warnings during SSR render (got ${errors.length})`
    );
  }
}

function makeMockNode(
  rs?: unknown,
  rr?: unknown,
  initialHidden = false
): MerchantReviewNodeLike & { hidden: boolean } {
  const dataset: Record<string, unknown> = {};
  if (rs !== undefined) dataset.rs = rs;
  if (rr !== undefined) dataset.rr = rr;
  return {
    dataset,
    hidden: initialHidden,
  };
}

function makeMockListEl(
  nodes: MerchantReviewNodeLike[],
  options?: {
    readonly throwOnSetAttr?: boolean;
    readonly throwOnQuery?: boolean;
    readonly throwOnHiddenSet?: boolean;
    readonly useForEachOnly?: boolean;
  }
): {
  readonly el: MerchantReviewListElementLike;
  readonly attrs: Record<string, string>;
  readonly state: {
    hidden: boolean;
    setAttrCalls: Array<[string, string]>;
    querySelectors: string[];
  };
} {
  const attrs: Record<string, string> = {};
  const state = {
    hidden: false,
    setAttrCalls: [] as Array<[string, string]>,
    querySelectors: [] as string[],
  };

  const el: MerchantReviewListElementLike = {
    get hidden() {
      return state.hidden;
    },
    set hidden(val: boolean) {
      if (options?.throwOnHiddenSet) {
        throw new Error('listEl.hidden setter failed');
      }
      state.hidden = val;
    },
    setAttribute(name: string, value: string) {
      assert.equal(this, el, 'setAttribute must preserve receiver');
      if (options?.throwOnSetAttr) {
        throw new Error('setAttribute failed');
      }
      attrs[name] = value;
      state.setAttrCalls.push([name, value]);
    },
    querySelectorAll(selector: string) {
      assert.equal(this, el, 'querySelectorAll must preserve receiver');
      state.querySelectors.push(selector);
      if (options?.throwOnQuery) {
        throw new Error('querySelectorAll failed');
      }
      if (options?.useForEachOnly) {
        return {
          forEach(cb: (node: MerchantReviewNodeLike) => void) {
            for (const node of nodes) {
              cb(node);
            }
          },
        };
      }
      return nodes;
    },
  };

  return { el, attrs, state };
}

function makeMockDoc(
  byId: Record<string, MerchantReviewListElementLike | null>,
  options?: { readonly throwOnGetById?: boolean }
): {
  readonly doc: MerchantReviewDocumentLike;
  readonly lookups: string[];
} {
  const lookups: string[] = [];
  const doc: MerchantReviewDocumentLike = {
    getElementById(id: string) {
      assert.equal(this, doc, 'getElementById must preserve receiver');
      lookups.push(id);
      if (options?.throwOnGetById) {
        throw new Error('getElementById failed');
      }
      return Object.hasOwn(byId, id) ? byId[id] : null;
    },
  };
  return { doc, lookups };
}

describe('MerchantReviewFilterTabs Wave 166 DOM guards & cleanup (DOS/Rate#5611)', () => {
  it('filters review nodes accurately across star/reply/all tabs and restores cleanly on unmount', () => {
    const n5Reply = makeMockNode('5', '1');
    const n5Plain = makeMockNode('5', '0');
    const n4Reply = makeMockNode('4', '1');
    const n1Plain = makeMockNode('1');

    const { el, attrs, state } = makeMockListEl([
      n5Reply,
      n5Plain,
      n4Reply,
      n1Plain,
    ]);
    const { doc, lookups } = makeMockDoc({ 'mer-rev-list': el });

    // Filter by 5 stars
    const res5 = applyMerchantReviewDomFilter({
      doc,
      listId: 'mer-rev-list',
      activeKey: '5',
      activeTabId: 'mer-rev-list-t-5',
    });
    assert.deepEqual(lookups, ['mer-rev-list']);
    assert.deepEqual(state.querySelectors, ['[data-rs]']);
    assert.equal(res5.applied, true);
    assert.equal(res5.noMatches, false);
    assert.equal(attrs['aria-labelledby'], 'mer-rev-list-t-5');
    assert.equal(state.hidden, false);
    assert.equal(n5Reply.hidden, false);
    assert.equal(n5Plain.hidden, false);
    assert.equal(n4Reply.hidden, true);
    assert.equal(n1Plain.hidden, true);

    // Cleanup restores all nodes and aria-labelledby
    res5.cleanup();
    assert.equal(state.hidden, false);
    assert.equal(attrs['aria-labelledby'], 'mer-rev-list-t-all');
    assert.equal(n5Reply.hidden, false);
    assert.equal(n5Plain.hidden, false);
    assert.equal(n4Reply.hidden, false);
    assert.equal(n1Plain.hidden, false);

    // Filter by reply
    const resReply = applyMerchantReviewDomFilter({
      doc,
      listId: 'mer-rev-list',
      activeKey: 'reply',
      activeTabId: 'mer-rev-list-t-reply',
    });
    assert.equal(resReply.applied, true);
    assert.equal(resReply.noMatches, false);
    assert.equal(n5Reply.hidden, false);
    assert.equal(n5Plain.hidden, true);
    assert.equal(n4Reply.hidden, false);
    assert.equal(n1Plain.hidden, true);
    resReply.cleanup();

    // Filter by 3 stars (0 matches -> listEl.hidden = true, noMatches = true)
    const res3 = applyMerchantReviewDomFilter({
      doc,
      listId: 'mer-rev-list',
      activeKey: '3',
      activeTabId: 'mer-rev-list-t-3',
    });
    assert.equal(res3.applied, true);
    assert.equal(res3.noMatches, true);
    assert.equal(state.hidden, true);
    assert.equal(n5Reply.hidden, true);
    assert.equal(n4Reply.hidden, true);

    res3.cleanup();
    assert.equal(state.hidden, false);
    assert.equal(attrs['aria-labelledby'], 'mer-rev-list-t-all');
    assert.equal(n5Reply.hidden, false);
    assert.equal(n4Reply.hidden, false);
  });

  it('handles missing document, invalid listId, missing/throwing getElementById, and revoked proxies safely', () => {
    const badDocs: Array<unknown> = [
      null,
      undefined,
      'not-a-doc',
      42,
      {},
      { getElementById: 'not-a-fn' },
      makeRevokedProxy({ getElementById: () => null }),
    ];
    for (const badDoc of badDocs) {
      const res = applyMerchantReviewDomFilter({
        doc: badDoc as MerchantReviewDocumentLike,
        listId: 'mer-rev-list',
        activeKey: '5',
      });
      assert.equal(res.applied, false);
      assert.equal(res.noMatches, null);
      assert.doesNotThrow(() => res.cleanup());
    }

    // Invalid listId never touches document.getElementById
    const { doc, lookups } = makeMockDoc({});
    for (const badListId of [null, undefined, '', '   ', '\u0000\uD800', 123]) {
      const res = applyMerchantReviewDomFilter({
        doc,
        listId: badListId,
        activeKey: 'all',
      });
      assert.equal(res.applied, false);
      assert.equal(res.noMatches, null);
      assert.doesNotThrow(() => res.cleanup());
    }
    assert.equal(lookups.length, 0);

    // Throwing getElementById fails closed
    const throwingDoc = makeMockDoc({}, { throwOnGetById: true });
    const resThrow = applyMerchantReviewDomFilter({
      doc: throwingDoc.doc,
      listId: 'mer-rev-list',
      activeKey: '5',
    });
    assert.equal(resThrow.applied, false);
    assert.equal(resThrow.noMatches, null);
    assert.doesNotThrow(() => resThrow.cleanup());

    // Revoked params object fails closed
    const resRevokedParams = applyMerchantReviewDomFilter(
      makeRevokedProxy({
        doc,
        listId: 'mer-rev-list',
        activeKey: 'all',
      })
    );
    assert.equal(resRevokedParams.applied, false);
    assert.equal(resRevokedParams.noMatches, null);
  });

  it('isolates failing setAttribute, querySelectorAll, dataset.rs/rr, node.hidden, and listEl.hidden per step', () => {
    // 1. setAttribute throws -> filtering still runs and cleanup still restores nodes
    const n1 = makeMockNode('5', '0');
    const n2 = makeMockNode('4', '0');
    const setAttrFail = makeMockListEl([n1, n2], { throwOnSetAttr: true });
    const doc1 = makeMockDoc({ 'list-1': setAttrFail.el }).doc;
    const res1 = applyMerchantReviewDomFilter({
      doc: doc1,
      listId: 'list-1',
      activeKey: '5',
    });
    assert.equal(res1.applied, true);
    assert.equal(res1.noMatches, false);
    assert.equal(n1.hidden, false);
    assert.equal(n2.hidden, true);
    assert.doesNotThrow(() => res1.cleanup());
    assert.equal(n2.hidden, false);
    assert.equal(setAttrFail.state.hidden, false);

    // 2. querySelectorAll throws -> does NOT falsely hide listEl, and cleanup still restores aria-labelledby
    const queryFail = makeMockListEl([], { throwOnQuery: true });
    const doc2 = makeMockDoc({ 'list-2': queryFail.el }).doc;
    const res2 = applyMerchantReviewDomFilter({
      doc: doc2,
      listId: 'list-2',
      activeKey: '5',
      activeTabId: 'list-2-t-5',
    });
    assert.equal(res2.applied, false);
    assert.equal(res2.noMatches, null);
    assert.equal(queryFail.state.hidden, false);
    assert.equal(queryFail.attrs['aria-labelledby'], 'list-2-t-5');
    res2.cleanup();
    assert.equal(queryFail.attrs['aria-labelledby'], 'list-2-t-all');
    assert.equal(queryFail.state.hidden, false);

    // 3. Per-node dataset.rs throwing does not block dataset.rr, and dataset.rr throwing does not corrupt dataset.rs
    const throwingRsWithReply: MerchantReviewNodeLike & { hidden: boolean } = {
      dataset: {
        get rs() {
          throw new Error('rs getter failed');
        },
        rr: '1',
      },
      hidden: false,
    };
    const validRsThrowingRr: MerchantReviewNodeLike & { hidden: boolean } = {
      dataset: {
        rs: '5',
        get rr() {
          throw new Error('rr getter failed');
        },
      },
      hidden: false,
    };
    const throwingDataset: MerchantReviewNodeLike & { hidden: boolean } = {
      get dataset(): MerchantReviewNodeLike['dataset'] {
        throw new Error('dataset getter failed');
      },
      hidden: false,
    };
    const throwingHiddenNode: MerchantReviewNodeLike = {
      dataset: { rs: '4', rr: '0' },
      get hidden() {
        return false;
      },
      set hidden(_v: boolean) {
        throw new Error('node.hidden setter failed');
      },
    };
    const trailingGoodNode = makeMockNode('5', '1');

    const mixedList = makeMockListEl([
      throwingRsWithReply,
      validRsThrowingRr,
      throwingDataset,
      throwingHiddenNode,
      trailingGoodNode,
    ]);
    const doc3 = makeMockDoc({ 'list-3': mixedList.el }).doc;

    const resReply = applyMerchantReviewDomFilter({
      doc: doc3,
      listId: 'list-3',
      activeKey: 'reply',
    });
    assert.equal(resReply.applied, true);
    assert.equal(resReply.noMatches, false);
    assert.equal(throwingRsWithReply.hidden, false);
    assert.equal(validRsThrowingRr.hidden, true);
    assert.equal(throwingDataset.hidden, true);
    assert.equal(trailingGoodNode.hidden, false);
    resReply.cleanup();

    const resFive = applyMerchantReviewDomFilter({
      doc: doc3,
      listId: 'list-3',
      activeKey: '5',
    });
    assert.equal(resFive.applied, true);
    assert.equal(resFive.noMatches, false);
    assert.equal(throwingRsWithReply.hidden, true);
    assert.equal(validRsThrowingRr.hidden, false);
    assert.equal(throwingDataset.hidden, true);
    assert.equal(trailingGoodNode.hidden, false);
    resFive.cleanup();

    // 4. listEl.hidden setter throws -> still returns applied/noMatches without throwing
    const hiddenFail = makeMockListEl([makeMockNode('4', '0')], {
      throwOnHiddenSet: true,
    });
    const doc4 = makeMockDoc({ 'list-4': hiddenFail.el }).doc;
    const res4 = applyMerchantReviewDomFilter({
      doc: doc4,
      listId: 'list-4',
      activeKey: '5',
    });
    assert.equal(res4.applied, true);
    assert.equal(res4.noMatches, true);
    assert.doesNotThrow(() => res4.cleanup());
  });

  it('unmount cleanup never lets one failing node or failing listEl.hidden abort restoring remaining nodes', () => {
    let failOnRestore = false;
    const nodeA = makeMockNode('4', '0');
    const nodeB: MerchantReviewNodeLike & { restoredAttempts: number } = {
      dataset: { rs: '4', rr: '0' },
      restoredAttempts: 0,
      get hidden() {
        return true;
      },
      set hidden(val: boolean) {
        if (!val && failOnRestore) {
          this.restoredAttempts += 1;
          throw new Error('nodeB restore failed');
        }
      },
    };
    const nodeC = makeMockNode('4', '0');
    const nodeD = makeMockNode('4', '0');

    let failListHiddenRestore = false;
    let listHiddenState = false;
    const attrs: Record<string, string> = {};
    const listEl: MerchantReviewListElementLike = {
      get hidden() {
        return listHiddenState;
      },
      set hidden(val: boolean) {
        if (!val && failListHiddenRestore) {
          throw new Error('listEl.hidden restore failed');
        }
        listHiddenState = val;
      },
      setAttribute(name: string, value: string) {
        attrs[name] = value;
      },
      querySelectorAll() {
        return [nodeA, nodeB, nodeC, nodeD];
      },
    };
    const { doc } = makeMockDoc({ 'mer-rev-list': listEl });

    // Filter to 5 stars -> hides all 4-star nodes and hides listEl
    const res = applyMerchantReviewDomFilter({
      doc,
      listId: 'mer-rev-list',
      activeKey: '5',
      activeTabId: 'mer-rev-list-t-5',
    });
    assert.equal(res.noMatches, true);
    assert.equal(listHiddenState, true);
    assert.equal(nodeA.hidden, true);
    assert.equal(nodeC.hidden, true);
    assert.equal(nodeD.hidden, true);

    // Enable nodeB throw during restore -> nodeA, nodeC, nodeD, AND listEl.hidden MUST all restore
    failOnRestore = true;
    assert.doesNotThrow(() => res.cleanup());
    assert.equal(listHiddenState, false);
    assert.equal(attrs['aria-labelledby'], 'mer-rev-list-t-all');
    assert.equal(nodeB.restoredAttempts, 1);
    assert.equal(nodeA.hidden, false);
    assert.equal(nodeC.hidden, false);
    assert.equal(nodeD.hidden, false);

    // Now re-filter and make listEl.hidden = false throw during restore -> aria-labelledby and all non-throwing nodes MUST still restore
    const res2 = applyMerchantReviewDomFilter({
      doc,
      listId: 'mer-rev-list',
      activeKey: '5',
      activeTabId: 'mer-rev-list-t-5',
    });
    assert.equal(nodeA.hidden, true);
    assert.equal(nodeC.hidden, true);
    assert.equal(nodeD.hidden, true);

    failListHiddenRestore = true;
    assert.doesNotThrow(() => res2.cleanup());
    assert.equal(attrs['aria-labelledby'], 'mer-rev-list-t-all');
    assert.equal(nodeA.hidden, false);
    assert.equal(nodeC.hidden, false);
    assert.equal(nodeD.hidden, false);
  });

  it('supports forEach-only NodeLists and ignores prototype pollution on sparse node arrays and datasets', () => {
    const n1 = makeMockNode('5', '1');
    const n2 = makeMockNode('3', '0');
    const forEachList = makeMockListEl([n1, n2], { useForEachOnly: true });
    const doc1 = makeMockDoc({ 'fe-list': forEachList.el }).doc;
    const res1 = applyMerchantReviewDomFilter({
      doc: doc1,
      listId: 'fe-list',
      activeKey: '5',
    });
    assert.equal(res1.applied, true);
    assert.equal(res1.noMatches, false);
    assert.equal(n1.hidden, false);
    assert.equal(n2.hidden, true);
    res1.cleanup();
    assert.equal(n2.hidden, false);

    // Prototype pollution on Object.prototype (rs/rr) and Array.prototype (index 1)
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<number, unknown>;
    const hadRs = Object.hasOwn(objProto, 'rs');
    const hadRr = Object.hasOwn(objProto, 'rr');
    const hadIdx1 = Object.hasOwn(arrProto, 1);
    const prevRs = objProto.rs;
    const prevRr = objProto.rr;
    const prevIdx1 = arrProto[1];

    try {
      objProto.rs = '5';
      objProto.rr = '1';
      const pollutedProtoNode = makeMockNode('5', '1');
      arrProto[1] = pollutedProtoNode;

      const cleanNode = makeMockNode(undefined, undefined);
      const sparseNodes: Array<MerchantReviewNodeLike | undefined> = new Array(
        2
      );
      sparseNodes[0] = cleanNode;

      const sparseListEl: MerchantReviewListElementLike = {
        hidden: false,
        setAttribute() {},
        querySelectorAll() {
          return sparseNodes;
        },
      };
      const doc2 = makeMockDoc({ 'sparse-list': sparseListEl }).doc;

      const resReply = applyMerchantReviewDomFilter({
        doc: doc2,
        listId: 'sparse-list',
        activeKey: 'reply',
      });
      assert.equal(resReply.applied, true);
      assert.equal(resReply.noMatches, true);
      assert.equal(cleanNode.hidden, true);
      assert.equal(pollutedProtoNode.hidden, false);
      resReply.cleanup();
    } finally {
      if (hadRs) objProto.rs = prevRs;
      else delete objProto.rs;
      if (hadRr) objProto.rr = prevRr;
      else delete objProto.rr;
      if (hadIdx1) arrProto[1] = prevIdx1;
      else delete arrProto[1];
    }
  });
});

describe('MerchantReviewFilterTabs Wave 166 star parsing (DOS/Rate#5611)', () => {
  it('validates finite non-negative star numbers and rejects malformed dataset.rs values', () => {
    // Valid finite non-negative numbers
    assert.equal(parseMerchantReviewNodeStar('5'), 5);
    assert.equal(parseMerchantReviewNodeStar('4'), 4);
    assert.equal(parseMerchantReviewNodeStar('0'), 0);
    assert.equal(parseMerchantReviewNodeStar('4.5'), 4.5);
    assert.equal(parseMerchantReviewNodeStar('  3  '), 3);
    assert.equal(parseMerchantReviewNodeStar(5), 5);
    assert.equal(parseMerchantReviewNodeStar(0), 0);
    assert.equal(Object.is(parseMerchantReviewNodeStar(-0), -0), false);
    assert.equal(parseMerchantReviewNodeStar(-0), 0);

    // Invalid: negative, non-finite, radix, control chars, lone surrogates, non-numeric
    const invalidInputs: unknown[] = [
      undefined,
      null,
      '',
      '   ',
      '-1',
      '-0',
      '-5.5',
      -1,
      -0.01,
      'NaN',
      'Infinity',
      '-Infinity',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '1e309',
      '0x5',
      '0b101',
      '0o5',
      'abc',
      '5★',
      '5\u0000',
      '5\n',
      '5\t',
      '5\uD800',
      '\uDC005',
      '5'.repeat(100),
      {},
      [],
      Symbol('5'),
    ];
    for (const sample of invalidInputs) {
      assert.equal(
        parseMerchantReviewNodeStar(sample),
        null,
        `Expected invalid star sample to return null: ${String(sample)}`
      );
    }

    // End-to-end: invalid data-rs values never match star tabs but remain visible on 'all' and honor 'reply'
    const badNaN = makeMockNode('NaN', '1');
    const badNeg = makeMockNode('-5', '0');
    const badHex = makeMockNode('0x5', '0');
    const badInf = makeMockNode('Infinity', '0');
    const badCtrl = makeMockNode('5\u0000', '0');
    const goodFive = makeMockNode('5', '0');

    const { el } = makeMockListEl([
      badNaN,
      badNeg,
      badHex,
      badInf,
      badCtrl,
      goodFive,
    ]);
    const { doc } = makeMockDoc({ 'star-list': el });

    const res5 = applyMerchantReviewDomFilter({
      doc,
      listId: 'star-list',
      activeKey: '5',
    });
    assert.equal(res5.applied, true);
    assert.equal(res5.noMatches, false);
    assert.equal(badNaN.hidden, true);
    assert.equal(badNeg.hidden, true);
    assert.equal(badHex.hidden, true);
    assert.equal(badInf.hidden, true);
    assert.equal(badCtrl.hidden, true);
    assert.equal(goodFive.hidden, false);
    res5.cleanup();

    const resReply = applyMerchantReviewDomFilter({
      doc,
      listId: 'star-list',
      activeKey: 'reply',
    });
    assert.equal(badNaN.hidden, false);
    assert.equal(goodFive.hidden, true);
    resReply.cleanup();

    const resAll = applyMerchantReviewDomFilter({
      doc,
      listId: 'star-list',
      activeKey: 'all',
    });
    assert.equal(resAll.noMatches, false);
    assert.equal(badNaN.hidden, false);
    assert.equal(badNeg.hidden, false);
    assert.equal(badHex.hidden, false);
    assert.equal(goodFive.hidden, false);
    resAll.cleanup();
  });
});

describe('MerchantReviewFilterTabs Wave 166 keyboard & focus guards (DOS/Rate#5611)', () => {
  it('ignores modified keystrokes so browser shortcuts like Alt+ArrowLeft/ArrowRight are never hijacked', () => {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'] as const;
    const modifiers = [
      { altKey: true },
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { altKey: true, shiftKey: true },
    ] as const;

    for (const key of keys) {
      for (const mod of modifiers) {
        let prevented = false;
        let selected: number | null = null;
        let focused: number | null = null;

        const handled = handleMerchantReviewTabKeyDown(
          {
            key,
            ...mod,
            preventDefault() {
              prevented = true;
            },
          },
          2,
          {
            selectTab(idx) {
              selected = idx;
            },
            focusTab(idx) {
              focused = idx;
              return true;
            },
          }
        );
        assert.equal(handled, false);
        assert.equal(prevented, false);
        assert.equal(selected, null);
        assert.equal(focused, null);
      }
    }
  });

  it('handles unmodified roving tab keys with index clamping and guards preventDefault/focus calls', () => {
    // Wrap forward from last tab (6 -> 0) and backward from first tab (0 -> 6)
    assert.equal(
      resolveMerchantReviewTabKeyNavigation({ key: 'ArrowRight' }, 6),
      0
    );
    assert.equal(
      resolveMerchantReviewTabKeyNavigation({ key: 'ArrowLeft' }, 0),
      6
    );
    assert.equal(resolveMerchantReviewTabKeyNavigation({ key: 'Home' }, 4), 0);
    assert.equal(resolveMerchantReviewTabKeyNavigation({ key: 'End' }, 1), 6);
    assert.equal(
      resolveMerchantReviewTabKeyNavigation({ key: 'Enter' }, 1),
      null
    );

    // Out-of-range and non-finite indices are clamped safely before navigation
    assert.equal(clampMerchantReviewTabIndex(-5), 0);
    assert.equal(clampMerchantReviewTabIndex(99), 6);
    assert.equal(clampMerchantReviewTabIndex(Number.NaN), 0);
    assert.equal(clampMerchantReviewTabIndex(Number.POSITIVE_INFINITY), 0);
    assert.equal(clampMerchantReviewTabIndex(2.9), 2);
    assert.equal(Object.is(clampMerchantReviewTabIndex(-0), -0), false);
    assert.equal(
      resolveMerchantReviewTabKeyNavigation({ key: 'ArrowRight' }, -10),
      1
    );
    assert.equal(
      resolveMerchantReviewTabKeyNavigation({ key: 'ArrowRight' }, 999),
      0
    );

    // Unmodified keystroke calls preventDefault, selectTab, and focusTab
    let prevented = false;
    let selected = -1;
    let focused = -1;
    const evt = {
      key: 'ArrowRight',
      preventDefault() {
        assert.equal(this, evt, 'preventDefault must preserve receiver');
        prevented = true;
      },
    };
    const ok = handleMerchantReviewTabKeyDown(evt, 1, {
      selectTab(idx) {
        selected = idx;
      },
      focusTab(idx) {
        focused = idx;
        return true;
      },
    });
    assert.equal(ok, true);
    assert.equal(prevented, true);
    assert.equal(selected, 2);
    assert.equal(focused, 2);

    // Throwing preventDefault does not abort selectTab or focusTab
    selected = -1;
    focused = -1;
    const ok2 = handleMerchantReviewTabKeyDown(
      {
        key: 'End',
        preventDefault() {
          throw new Error('preventDefault failed');
        },
      },
      0,
      {
        selectTab(idx) {
          selected = idx;
        },
        focusTab(idx) {
          focused = idx;
          return true;
        },
      }
    );
    assert.equal(ok2, true);
    assert.equal(selected, 6);
    assert.equal(focused, 6);

    // Hostile event objects fail closed
    assert.equal(resolveMerchantReviewTabKeyNavigation(null, 0), null);
    assert.equal(
      resolveMerchantReviewTabKeyNavigation(
        makeRevokedProxy({ key: 'ArrowRight' }),
        0
      ),
      null
    );
    assert.equal(
      resolveMerchantReviewTabKeyNavigation(
        {
          get altKey() {
            throw new Error('boom');
          },
          key: 'ArrowRight',
        },
        0
      ),
      null
    );
  });

  it('guards .focus() calls with function checks, own-slot checks, and try/catch', () => {
    let focusCount = 0;
    const goodBtn = {
      id: 'tab-0',
      focus() {
        assert.equal(this, goodBtn, 'focus must preserve receiver');
        focusCount += 1;
      },
    };
    const throwingBtn = {
      focus() {
        throw new Error('focus failed');
      },
    };
    const throwingGetterBtn = {
      get focus() {
        throw new Error('focus getter failed');
      },
    };
    const nonFnFocusBtn = { focus: 'not-a-function' };

    const tabs = [goodBtn, throwingBtn, throwingGetterBtn, nonFnFocusBtn, null];
    assert.equal(focusSafeMerchantReviewTab(tabs, 0), true);
    assert.equal(focusCount, 1);
    assert.equal(focusSafeMerchantReviewTab(tabs, 1), false);
    assert.equal(focusSafeMerchantReviewTab(tabs, 2), false);
    assert.equal(focusSafeMerchantReviewTab(tabs, 3), false);
    assert.equal(focusSafeMerchantReviewTab(tabs, 4), false);
    // Out-of-range index on shorter tab array does NOT focus wrong tab
    assert.equal(focusSafeMerchantReviewTab([goodBtn], 5), false);
    assert.equal(focusCount, 1);

    // Non-array / revoked proxy inputs
    assert.equal(focusSafeMerchantReviewTab(null, 0), false);
    assert.equal(focusSafeMerchantReviewTab({ 0: goodBtn }, 0), false);
    assert.equal(
      focusSafeMerchantReviewTab(makeRevokedProxy([goodBtn]), 0),
      false
    );

    // Sparse tabRefs array must not walk Array.prototype
    const arrProto = Array.prototype as unknown as Record<number, unknown>;
    const hadIdx1 = Object.hasOwn(arrProto, 1);
    const prevIdx1 = arrProto[1];
    let protoFocused = false;
    try {
      arrProto[1] = {
        focus() {
          protoFocused = true;
        },
      };
      const sparseTabs: Array<unknown> = new Array(3);
      sparseTabs[0] = goodBtn;
      assert.equal(focusSafeMerchantReviewTab(sparseTabs, 1), false);
      assert.equal(protoFocused, false);
    } finally {
      if (hadIdx1) arrProto[1] = prevIdx1;
      else delete arrProto[1];
    }
  });
});

describe('MerchantReviewFilterTabs Wave 166 props hardening & SSR (DOS/Rate#5611)', () => {
  it('hardens listId, counts, labels, and filter key against null, non-array, sparse, prototype, non-finite, control chars, and lone surrogates', () => {
    // listId sanitization
    assert.equal(sanitizeMerchantReviewListId('mer-rev-list'), 'mer-rev-list');
    assert.equal(
      sanitizeMerchantReviewListId('  mer-rev\u0000\n\t-list\uD800  '),
      'mer-rev-list'
    );
    assert.equal(sanitizeMerchantReviewListId('rev list id'), 'revlistid');
    assert.equal(sanitizeMerchantReviewListId(null), '');
    assert.equal(sanitizeMerchantReviewListId(undefined), '');
    assert.equal(sanitizeMerchantReviewListId(123), '');
    assert.equal(sanitizeMerchantReviewListId('\u0000\u001F\uD800'), '');
    assert.equal(
      sanitizeMerchantReviewListId('a'.repeat(500)).length,
      MAX_MERCHANT_REVIEW_LIST_ID_LENGTH
    );

    // Ensure UTF-16 safe truncation never leaves a trailing lone surrogate
    const emojiId = 'a'.repeat(MAX_MERCHANT_REVIEW_LIST_ID_LENGTH - 1) + '😀';
    const cappedId = sanitizeMerchantReviewListId(emojiId);
    assert.equal(HAS_LONE_SURROGATE_RE.test(cappedId), false);
    assert.equal(cappedId.length, MAX_MERCHANT_REVIEW_LIST_ID_LENGTH - 1);

    // Count normalization
    assert.equal(normalizeMerchantReviewCount(5), 5);
    assert.equal(normalizeMerchantReviewCount(0), 0);
    assert.equal(Object.is(normalizeMerchantReviewCount(-0), -0), false);
    assert.equal(normalizeMerchantReviewCount(-0), 0);
    assert.equal(normalizeMerchantReviewCount(-4), 0);
    assert.equal(normalizeMerchantReviewCount(Number.NaN), 0);
    assert.equal(normalizeMerchantReviewCount(Number.POSITIVE_INFINITY), 0);
    assert.equal(normalizeMerchantReviewCount(Number.NEGATIVE_INFINITY), 0);
    assert.equal(normalizeMerchantReviewCount(3.9), 3);
    assert.equal(normalizeMerchantReviewCount(1e308), Number.MAX_SAFE_INTEGER);
    assert.equal(normalizeMerchantReviewCount('5'), 0);
    assert.equal(normalizeMerchantReviewCount(null), 0);

    // Counts tuple hardening
    assert.deepEqual(
      normalizeMerchantReviewCounts(null),
      [0, 0, 0, 0, 0, 0, 0]
    );
    assert.deepEqual(
      normalizeMerchantReviewCounts({ 0: 5, length: 7 }),
      [0, 0, 0, 0, 0, 0, 0]
    );
    assert.deepEqual(
      normalizeMerchantReviewCounts(makeRevokedProxy([1, 2, 3, 4, 5, 6, 7])),
      [0, 0, 0, 0, 0, 0, 0]
    );
    assert.deepEqual(
      normalizeMerchantReviewCounts([
        10,
        -5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        2.8,
        '3',
        -0,
      ]),
      [10, 0, 0, 0, 2, 0, 0]
    );

    // Labels tuple hardening
    assert.equal(
      sanitizeMerchantReviewLabel('  Filter\u0000\n\treviews\uD800  '),
      'Filter reviews'
    );
    assert.equal(
      sanitizeMerchantReviewLabel('x'.repeat(500)).length,
      MAX_MERCHANT_REVIEW_LABEL_LENGTH
    );
    assert.deepEqual(normalizeMerchantReviewLabels(null), ['', '', '', '', '']);
    assert.deepEqual(normalizeMerchantReviewLabels({ 0: 'Aria', length: 5 }), [
      '',
      '',
      '',
      '',
      '',
    ]);
    assert.deepEqual(
      normalizeMerchantReviewLabels(
        makeRevokedProxy(['A', 'B', 'C', 'D', 'E'])
      ),
      ['', '', '', '', '']
    );

    // Sparse arrays + polluted prototypes for both counts and labels
    const arrProto = Array.prototype as unknown as Record<number, unknown>;
    const hadIdx1 = Object.hasOwn(arrProto, 1);
    const hadIdx2 = Object.hasOwn(arrProto, 2);
    const prevIdx1 = arrProto[1];
    const prevIdx2 = arrProto[2];
    try {
      arrProto[1] = 777;
      arrProto[2] = 'POLLUTED_LABEL';

      const sparseCounts = new Array(7);
      sparseCounts[0] = 4;
      assert.deepEqual(
        normalizeMerchantReviewCounts(sparseCounts),
        [4, 0, 0, 0, 0, 0, 0]
      );

      const sparseLabels = new Array(5);
      sparseLabels[0] = 'Filter reviews';
      assert.deepEqual(normalizeMerchantReviewLabels(sparseLabels), [
        'Filter reviews',
        '',
        '',
        '',
        '',
      ]);
    } finally {
      if (hadIdx1) arrProto[1] = prevIdx1;
      else delete arrProto[1];
      if (hadIdx2) arrProto[2] = prevIdx2;
      else delete arrProto[2];
    }

    // Throwing element getters on counts/labels arrays
    const throwingCounts: unknown[] = [3, 0, 0, 0, 0, 0, 0];
    Object.defineProperty(throwingCounts, 1, {
      get() {
        throw new Error('count getter threw');
      },
    });
    assert.deepEqual(
      normalizeMerchantReviewCounts(throwingCounts),
      [3, 0, 0, 0, 0, 0, 0]
    );

    const throwingLabels: unknown[] = [
      'Aria',
      'All',
      'Reply',
      'Empty',
      'Reset',
    ];
    Object.defineProperty(throwingLabels, 2, {
      get() {
        throw new Error('label getter threw');
      },
    });
    assert.deepEqual(normalizeMerchantReviewLabels(throwingLabels), [
      'Aria',
      'All',
      '',
      'Empty',
      'Reset',
    ]);

    // Filter key normalization
    assert.equal(normalizeMerchantReviewFilterKey('5'), '5');
    assert.equal(normalizeMerchantReviewFilterKey('reply'), 'reply');
    assert.equal(normalizeMerchantReviewFilterKey('all'), 'all');
    assert.equal(normalizeMerchantReviewFilterKey('__proto__'), 'all');
    assert.equal(normalizeMerchantReviewFilterKey('6'), 'all');
    assert.equal(normalizeMerchantReviewFilterKey(null), 'all');
  });

  it('renders cleanly in SSR for both normal and hostile/malformed props with zero console errors', () => {
    // Valid props preserve exact expected markup and attributes
    const cleanHtml = renderWithZeroConsoleErrors(
      React.createElement(MerchantReviewFilterTabs, {
        listId: 'mer-rev-list',
        counts: [5, 3, 2, 0, 0, 0, 1],
        labels: [
          'Filter reviews',
          'All',
          'Seller reply',
          'No reviews match this filter.',
          'Show all',
        ],
      })
    );
    assert.ok(cleanHtml.includes('role="tablist"'));
    assert.ok(cleanHtml.includes('aria-label="Filter reviews"'));
    assert.ok(cleanHtml.includes('id="mer-rev-list-t-all"'));
    assert.ok(cleanHtml.includes('aria-controls="mer-rev-list"'));
    assert.ok(cleanHtml.includes('id="mer-rev-list-empty"'));
    assert.ok(cleanHtml.includes('All (5)'));
    assert.ok(cleanHtml.includes('5★ (3)'));
    assert.ok(cleanHtml.includes('Seller reply (1)'));
    assert.equal(HAS_CONTROL_CHAR_RE.test(cleanHtml), false);
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleanHtml), false);

    // Hostile/malformed props render safely with fallback prefix and sanitized text
    const hostileHtml = renderWithZeroConsoleErrors(
      React.createElement(MerchantReviewFilterTabs, {
        listId: null as unknown as string,
        counts: [
          Number.NaN,
          -5,
          Number.POSITIVE_INFINITY,
          undefined,
          null,
          '2',
          -0,
        ] as unknown as readonly [
          number,
          number,
          number,
          number,
          number,
          number,
          number,
        ],
        labels: [
          'Aria\u0000\uD800Label',
          'All\u0007\uDC00',
          null,
          'Empty\u001F\uD800State',
          'Reset\n\tBtn',
        ] as unknown as readonly [string, string, string, string, string],
      })
    );
    assert.ok(
      hostileHtml.includes(`id="${DEFAULT_MERCHANT_REVIEW_LIST_ID}-t-all"`)
    );
    assert.ok(
      hostileHtml.includes(`id="${DEFAULT_MERCHANT_REVIEW_LIST_ID}-empty"`)
    );
    assert.ok(hostileHtml.includes('aria-label="AriaLabel"'));
    assert.ok(hostileHtml.includes('All (0)'));
    assert.ok(hostileHtml.includes('EmptyState'));
    assert.ok(hostileHtml.includes('Reset Btn'));
    assert.equal(HAS_CONTROL_CHAR_RE.test(hostileHtml), false);
    assert.equal(HAS_LONE_SURROGATE_RE.test(hostileHtml), false);
  });

  it('maintains strict zero em/en-dash and zero 10-point rating hygiene in component and test files', () => {
    for (const filePath of [COMPONENT_PATH, TEST_PATH]) {
      const src = readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `Found em-dash or en-dash in ${filePath}`
      );
      assert.doesNotMatch(
        src,
        /\b\d+(?:[.,]\d+)?\s*\/\s*10\b/,
        `Found 10-point scale string in ${filePath}`
      );
    }
  });
});

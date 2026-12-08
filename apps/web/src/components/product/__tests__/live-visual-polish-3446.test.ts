import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const pdvPagePath = join(
  here,
  '../../../app/[locale]/smartphones/[slug]/page.tsx'
);
const offersExplorerPath = join(
  here,
  '../../leaderboard/ProductOffersExplorer.tsx'
);

describe('Wave EM v5 live visual polish fixes (DOS/Rate#3446)', () => {
  const pageSrc = readFileSync(pdvPagePath, 'utf8');
  const offersSrc = readFileSync(offersExplorerPath, 'utf8');

  it('renders pdv-sidebar-contact rows with flex spacing, hairline dividers, and no block-override rate-sb-link', () => {
    const contactIdx = pageSrc.indexOf('data-testid="pdv-sidebar-contact"');
    assert.ok(contactIdx !== -1, 'pdv-sidebar-contact card must exist');
    const sellersIdx = pageSrc.indexOf(
      'data-testid="pdv-sidebar-sellers"',
      contactIdx
    );
    assert.ok(sellersIdx > contactIdx, 'pdv-sidebar-sellers must follow');

    const contactCard = pageSrc.slice(contactIdx - 80, sellersIdx);
    assert.ok(
      contactCard.includes('flex flex-col gap-[8px]!'),
      'pdv-sidebar-contact must stack rows vertically with gap-[8px]!'
    );
    assert.equal(
      contactCard.includes('rate-sb-row rate-sb-link'),
      false,
      'contact rows must not combine rate-sb-row with rate-sb-link (display: block breaks flex row spacing)'
    );
    assert.ok(
      contactCard.includes('specStyles.ct'),
      'pdv-sidebar-contact must apply specStyles.ct for min-h-[28px] and primary ink styling'
    );
    assert.ok(
      contactCard.includes('className="rate-sb-row"'),
      'contact rows must use flex rate-sb-row (hairline top divider + flex spacing)'
    );
    assert.ok(
      contactCard.includes(
        'shrink-0 text-[12px] font-semibold text-ink-primary'
      ),
      'directions link label must remain shrink-0 with primary ink color'
    );
  });

  it('keeps offers table price and verdict badge on a single line with whitespace-nowrap', () => {
    const priceCellIdx = offersSrc.indexOf(
      "data-label={t('offersColRecordedPrice')}"
    );
    assert.ok(priceCellIdx !== -1, 'recorded price cell must exist');
    const auditCellIdx = offersSrc.indexOf(
      "data-label={t('offersColAuditSource')}",
      priceCellIdx
    );
    assert.ok(auditCellIdx > priceCellIdx, 'audit source cell must follow');

    const priceCell = offersSrc.slice(priceCellIdx, auditCellIdx);
    assert.ok(
      priceCell.includes(
        'className="rate-tabular whitespace-nowrap font-bold"'
      ),
      'current price must have whitespace-nowrap so currency symbol stays on one line'
    );
    assert.ok(
      priceCell.includes(
        'className="rate-tabular whitespace-nowrap text-fg-secondary line-through"'
      ),
      'original price must have whitespace-nowrap'
    );
    assert.ok(
      priceCell.includes('className="whitespace-nowrap"'),
      'discount verdict badge must have whitespace-nowrap so short labels do not wrap'
    );
  });

  it('renders #specs-section eyebrow pill with inline-block! w-fit instead of full-width block!', () => {
    const specsIdx = pageSrc.indexOf('id="specs-section"');
    assert.ok(specsIdx !== -1, '#specs-section must exist');
    const specsHeader = pageSrc.slice(specsIdx, specsIdx + 500);

    assert.ok(
      specsHeader.includes(
        'className="rate-eyebrow mb-[4px] inline-block! w-fit text-fg-secondary!"'
      ),
      '#specs-section eyebrow pill must use inline-block! w-fit to hug its text'
    );
    assert.equal(
      specsHeader.includes('rate-eyebrow mb-[4px] block!'),
      false,
      '#specs-section eyebrow pill must not use block!'
    );
  });
});

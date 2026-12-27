import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { expertScore10ToStars5 } from '@/lib/rating-display';
import { computeProductValueMetrics } from '../ProductValueCalculator';
import {
  buildShareAuditCsvContent,
  buildShareAuditJsonPayload,
  buildShareAuditMarkdown,
  normalizeShareAuditFields,
  type ShareAuditCsvTranslatorKey,
  type ShareAuditMarkdownTranslatorKey,
} from '../ProductShareAuditButton';

const MD_TRANSLATIONS: Record<ShareAuditMarkdownTranslatorKey, string> = {
  shareAuditPriceSources: '{price} VND ({count} sources)',
  shareAuditPriceSourcesCurrency: '{price} ({count} sources)',
  shareAuditUpdating: 'Updating',
  shareAuditMdUserScoreVal: '★ {score} ({count} reviews)',
  shareAuditMdNoReviews: 'No reviews yet',
  shareAuditMdNoExpert: 'N/A',
  shareAuditMdTitle: '### {name} ({brand})',
  shareAuditMdUserScore: '- User score: {score}',
  shareAuditMdExpertScore: '- Expert score: {score}',
  shareAuditMdAutomatedBenchmarkScore: '- Automated benchmark score: {score}',
  shareAuditMdKeySpecs: '- Key specs: {specs}',
  shareAuditMdMinPrice: '- Lowest price: {price}',
  shareAuditMdRadar: '- Price signal: {signal}',
  shareAuditMdModelKey: '- Model ID: `{modelKey}`',
  shareAuditMdUrl: '- URL: {url}',
};

const CSV_TRANSLATIONS: Record<ShareAuditCsvTranslatorKey, string> = {
  shareAuditCsvColDevice: 'Device',
  shareAuditCsvColBrand: 'Brand',
  shareAuditCsvColModelKey: 'Model ID',
  shareAuditCsvColUserScore: 'User score',
  shareAuditCsvColExpertScore: 'Expert score (stars)',
  shareAuditCsvColAutomatedBenchmarkScore: 'Automated benchmark score (stars)',
  shareAuditCsvColAuthenticReviews: 'Genuine reviews',
  shareAuditCsvColMinPrice: 'Lowest price (VND)',
  shareAuditCsvColOfferCount: 'Checked offer count',
  shareAuditCsvColKeySpecs: 'Key specs',
};

function tMarkdown(
  key: ShareAuditMarkdownTranslatorKey,
  values?: Record<string, string | number>
): string {
  let out = MD_TRANSLATIONS[key];
  if (values) {
    for (const [k, v] of Object.entries(values)) {
      out = out.replaceAll(`{${k}}`, String(v));
    }
  }
  return out;
}

function tCsv(key: ShareAuditCsvTranslatorKey): string {
  return CSV_TRANSLATIONS[key];
}

function getCsvRowCells(csv: string): string[] {
  const clean = csv.startsWith('\uFEFF') ? csv.slice(1) : csv;
  const lines = clean.split('\n');
  assert.equal(
    lines.length,
    2,
    'CSV output must contain header and 1 data row'
  );
  return lines[1]!.split(',');
}

describe('DOS/Rate#5687: stop double-scaling low 10-point expertScore10', () => {
  it('computeProductValueMetrics keeps low 10-point expertScore10 unscaled when userScore5 is 0', () => {
    const minPriceVnd = 10_000_000;
    const cases: ReadonlyArray<{
      readonly expertScore10: number;
      readonly expectedCombined10: number;
      readonly expectedCostPerStar: number;
    }> = [
      {
        expertScore10: 2.0,
        expectedCombined10: 2,
        expectedCostPerStar: Math.round(minPriceVnd / 1.0),
      },
      {
        expertScore10: 4.0,
        expectedCombined10: 4,
        expectedCostPerStar: Math.round(minPriceVnd / 2.0),
      },
      {
        expertScore10: 4.5,
        expectedCombined10: 4.5,
        expectedCostPerStar: Math.round(minPriceVnd / 2.25),
      },
      {
        expertScore10: 5.0,
        expectedCombined10: 5,
        expectedCostPerStar: Math.round(minPriceVnd / 2.5),
      },
      {
        expertScore10: 6.4,
        expectedCombined10: 6.4,
        expectedCostPerStar: Math.round(minPriceVnd / 3.2),
      },
      {
        expertScore10: 9.2,
        expectedCombined10: 9.2,
        expectedCostPerStar: Math.round(minPriceVnd / 4.6),
      },
      {
        expertScore10: 10,
        expectedCombined10: 10,
        expectedCostPerStar: Math.round(minPriceVnd / 5.0),
      },
      {
        expertScore10: 12,
        expectedCombined10: 10,
        expectedCostPerStar: Math.round(minPriceVnd / 5.0),
      },
    ];

    for (const c of cases) {
      const result = computeProductValueMetrics({
        brand: 'Samsung',
        categorySlug: 'smartphones',
        minPriceVnd,
        maxPriceVnd: minPriceVnd,
        userScore5: 0,
        expertScore10: c.expertScore10,
        months: 24,
        includeResale: false,
      });
      assert.equal(
        result.combined10,
        c.expectedCombined10,
        `expertScore10=${c.expertScore10} must yield combined10=${c.expectedCombined10}`
      );
      assert.equal(
        result.costPerStar,
        c.expectedCostPerStar,
        `expertScore10=${c.expertScore10} must yield costPerStar=${c.expectedCostPerStar}`
      );
    }
  });

  it('computeProductValueMetrics weights userScore5 (60%) and unscaled low expertScore10 (40%)', () => {
    const metrics = computeProductValueMetrics({
      brand: 'Apple',
      categorySlug: 'smartphones',
      minPriceVnd: 20_000_000,
      maxPriceVnd: 22_000_000,
      userScore5: 4.5,
      expertScore10: 4.5,
      months: 24,
      includeResale: false,
    });
    // 4.5 * 2 * 0.6 + 4.5 * 0.4 = 5.4 + 1.8 = 7.2
    assert.equal(metrics.combined10, 7.2);
    assert.equal(metrics.costPerStar, Math.round(20_000_000 / (7.2 / 2)));
  });

  it('computeProductValueMetrics treats non-positive, null, undefined, NaN, and Infinity expertScore10 as unscored', () => {
    const unscoredInputs: ReadonlyArray<number | null | undefined> = [
      0,
      -0,
      -1,
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];

    for (const expertScore10 of unscoredInputs) {
      const noUser = computeProductValueMetrics({
        brand: 'Apple',
        categorySlug: 'smartphones',
        minPriceVnd: 15_000_000,
        maxPriceVnd: 15_000_000,
        userScore5: 0,
        expertScore10: expertScore10 as number | null,
        months: 24,
        includeResale: false,
      });
      assert.equal(noUser.combined10, 0);
      assert.equal(noUser.costPerStar, 0);

      const withUser = computeProductValueMetrics({
        brand: 'Apple',
        categorySlug: 'smartphones',
        minPriceVnd: 15_000_000,
        maxPriceVnd: 15_000_000,
        userScore5: 4.0,
        expertScore10: expertScore10 as number | null,
        months: 24,
        includeResale: false,
      });
      assert.equal(withUser.combined10, 8);
      assert.equal(withUser.costPerStar, Math.round(15_000_000 / 4));
    }
  });

  it('normalizeShareAuditFields clamps finite positive expertScore10 to (0, 10] without doubling <= 5', () => {
    const validCases: ReadonlyArray<{
      readonly input: number;
      readonly expectedScore10: number;
      readonly expectedStars5: number;
    }> = [
      { input: 2.0, expectedScore10: 2, expectedStars5: 1.0 },
      { input: 4.0, expectedScore10: 4, expectedStars5: 2.0 },
      { input: 4.5, expectedScore10: 4.5, expectedStars5: 2.3 },
      { input: 4.6, expectedScore10: 4.6, expectedStars5: 2.3 },
      { input: 5.0, expectedScore10: 5, expectedStars5: 2.5 },
      { input: 6.4, expectedScore10: 6.4, expectedStars5: 3.2 },
      { input: 8.35, expectedScore10: 8.4, expectedStars5: 4.2 },
      { input: 9.2, expectedScore10: 9.2, expectedStars5: 4.6 },
      { input: 10, expectedScore10: 10, expectedStars5: 5.0 },
      { input: 12, expectedScore10: 10, expectedStars5: 5.0 },
    ];

    for (const c of validCases) {
      const normalized = normalizeShareAuditFields({
        modelKey: 'sample:model',
        userScore5: 4.0,
        expertScore10: c.input,
        authenticReviews: 10,
        minPriceVnd: 12_000_000,
        offerCount: 3,
      });
      assert.equal(
        normalized.safeExpertScore10,
        c.expectedScore10,
        `normalizeShareAuditFields(${c.input}) must return safeExpertScore10=${c.expectedScore10}`
      );
      assert.equal(
        expertScore10ToStars5(normalized.safeExpertScore10),
        c.expectedStars5,
        `expertScore10ToStars5(${c.expectedScore10}) must yield ${c.expectedStars5}`
      );
    }

    const unscoredInputs: ReadonlyArray<number | null | undefined> = [
      0,
      -0,
      -1,
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];

    for (const raw of unscoredInputs) {
      const normalized = normalizeShareAuditFields({
        modelKey: 'sample:model',
        userScore5: 4.0,
        expertScore10: raw as number | null,
        authenticReviews: 10,
        minPriceVnd: 12_000_000,
        offerCount: 3,
      });
      assert.equal(normalized.safeExpertScore10, null);
    }
  });

  it('buildShareAuditMarkdown exports 5-star expert ratings without double-scaling low scores', () => {
    const cases: ReadonlyArray<{
      readonly expertScore10: number | null;
      readonly expectedEn: string;
      readonly expectedVi: string;
      readonly forbiddenEn?: string;
    }> = [
      {
        expertScore10: 2.0,
        expectedEn: '★ 1.0',
        expectedVi: '★ 1,0',
        forbiddenEn: '★ 2.0',
      },
      {
        expertScore10: 4.0,
        expectedEn: '★ 2.0',
        expectedVi: '★ 2,0',
        forbiddenEn: '★ 4.0',
      },
      {
        expertScore10: 4.5,
        expectedEn: '★ 2.3',
        expectedVi: '★ 2,3',
        forbiddenEn: '★ 4.5',
      },
      {
        expertScore10: 5.0,
        expectedEn: '★ 2.5',
        expectedVi: '★ 2,5',
        forbiddenEn: '★ 5.0',
      },
      {
        expertScore10: 6.4,
        expectedEn: '★ 3.2',
        expectedVi: '★ 3,2',
      },
      {
        expertScore10: 9.2,
        expectedEn: '★ 4.6',
        expectedVi: '★ 4,6',
      },
      {
        expertScore10: 10,
        expectedEn: '★ 5.0',
        expectedVi: '★ 5,0',
      },
      {
        expertScore10: 12,
        expectedEn: '★ 5.0',
        expectedVi: '★ 5,0',
      },
      {
        expertScore10: 0,
        expectedEn: 'N/A',
        expectedVi: 'N/A',
      },
      {
        expertScore10: -1,
        expectedEn: 'N/A',
        expectedVi: 'N/A',
      },
      {
        expertScore10: null,
        expectedEn: 'N/A',
        expectedVi: 'N/A',
      },
      {
        expertScore10: Number.NaN,
        expectedEn: 'N/A',
        expectedVi: 'N/A',
      },
    ];

    for (const c of cases) {
      const mdEn = buildShareAuditMarkdown({
        name: 'Budget Phone',
        brand: 'BrandX',
        modelKey: 'brandx:budget-phone',
        userScore5: 0,
        expertScore10: c.expertScore10,
        authenticReviews: 0,
        minPriceVnd: 5_000_000,
        offerCount: 2,
        url: 'https://rate.vn/smartphones/budget-phone',
        locale: 'en',
        t: tMarkdown,
      });
      assert.ok(
        mdEn.includes(`- Expert score: ${c.expectedEn}`),
        `en markdown for expertScore10=${String(c.expertScore10)} must include "${c.expectedEn}", got:\n${mdEn}`
      );
      if (c.forbiddenEn) {
        assert.ok(
          !mdEn.includes(`- Expert score: ${c.forbiddenEn}`),
          `en markdown for expertScore10=${String(c.expertScore10)} must not double-scale to "${c.forbiddenEn}"`
        );
      }

      const mdVi = buildShareAuditMarkdown({
        name: 'Budget Phone',
        brand: 'BrandX',
        modelKey: 'brandx:budget-phone',
        userScore5: 0,
        expertScore10: c.expertScore10,
        authenticReviews: 0,
        minPriceVnd: 5_000_000,
        offerCount: 2,
        url: 'https://rate.vn/vi/smartphones/budget-phone',
        locale: 'vi',
        t: tMarkdown,
      });
      assert.ok(
        mdVi.includes(`- Expert score: ${c.expectedVi}`),
        `vi markdown for expertScore10=${String(c.expertScore10)} must include "${c.expectedVi}", got:\n${mdVi}`
      );
    }
  });

  it('buildShareAuditCsvContent exports unscaled 5-star expert ratings across low, high, overflow, and unscored inputs', () => {
    const cases: ReadonlyArray<{
      readonly expertScore10: number | null;
      readonly expectedCsvStarCell: string;
    }> = [
      { expertScore10: 2.0, expectedCsvStarCell: '1.0' },
      { expertScore10: 4.0, expectedCsvStarCell: '2.0' },
      { expertScore10: 4.5, expectedCsvStarCell: '2.3' },
      { expertScore10: 5.0, expectedCsvStarCell: '2.5' },
      { expertScore10: 6.4, expectedCsvStarCell: '3.2' },
      { expertScore10: 9.2, expectedCsvStarCell: '4.6' },
      { expertScore10: 10, expectedCsvStarCell: '5.0' },
      { expertScore10: 12, expectedCsvStarCell: '5.0' },
      { expertScore10: 0, expectedCsvStarCell: '' },
      { expertScore10: -1, expectedCsvStarCell: '' },
      { expertScore10: null, expectedCsvStarCell: '' },
      { expertScore10: Number.NaN, expectedCsvStarCell: '' },
    ];

    for (const c of cases) {
      const csv = buildShareAuditCsvContent({
        name: 'Budget Phone',
        brand: 'BrandX',
        modelKey: 'brandx:budget-phone',
        userScore5: 3.5,
        expertScore10: c.expertScore10,
        authenticReviews: 5,
        minPriceVnd: 5_000_000,
        offerCount: 2,
        locale: 'en',
        t: tCsv,
      });
      const cells = getCsvRowCells(csv);
      assert.equal(
        cells[4],
        c.expectedCsvStarCell,
        `CSV expert star cell for expertScore10=${String(c.expertScore10)} must be "${c.expectedCsvStarCell}"`
      );
    }
  });

  it('buildShareAuditJsonPayload preserves unscaled expertScore10 machine field and guards unscored/overflow values', () => {
    const cases: ReadonlyArray<{
      readonly expertScore10: number | null;
      readonly expectedJsonScore10: number | null;
      readonly expectedOrigin: 'external_expert' | null;
    }> = [
      {
        expertScore10: 2.0,
        expectedJsonScore10: 2,
        expectedOrigin: 'external_expert',
      },
      {
        expertScore10: 4.0,
        expectedJsonScore10: 4,
        expectedOrigin: 'external_expert',
      },
      {
        expertScore10: 4.5,
        expectedJsonScore10: 4.5,
        expectedOrigin: 'external_expert',
      },
      {
        expertScore10: 5.0,
        expectedJsonScore10: 5,
        expectedOrigin: 'external_expert',
      },
      {
        expertScore10: 6.4,
        expectedJsonScore10: 6.4,
        expectedOrigin: 'external_expert',
      },
      {
        expertScore10: 9.2,
        expectedJsonScore10: 9.2,
        expectedOrigin: 'external_expert',
      },
      {
        expertScore10: 10,
        expectedJsonScore10: 10,
        expectedOrigin: 'external_expert',
      },
      {
        expertScore10: 12,
        expectedJsonScore10: 10,
        expectedOrigin: 'external_expert',
      },
      { expertScore10: 0, expectedJsonScore10: null, expectedOrigin: null },
      { expertScore10: -1, expectedJsonScore10: null, expectedOrigin: null },
      { expertScore10: null, expectedJsonScore10: null, expectedOrigin: null },
      {
        expertScore10: Number.NaN,
        expectedJsonScore10: null,
        expectedOrigin: null,
      },
    ];

    for (const c of cases) {
      const payload = buildShareAuditJsonPayload({
        name: 'Budget Phone',
        brand: 'BrandX',
        modelKey: 'brandx:budget-phone',
        userScore5: 3.5,
        expertScore10: c.expertScore10,
        authenticReviews: 5,
        minPriceVnd: 5_000_000,
        offerCount: 2,
        locale: 'en',
        exportedAt: '2026-12-27T11:00:00.000Z',
      });
      assert.equal(
        payload.product.expertScore10,
        c.expectedJsonScore10,
        `JSON expertScore10 for input=${String(c.expertScore10)} must be ${String(c.expectedJsonScore10)}`
      );
      assert.equal(payload.product.expertScoreOrigin, c.expectedOrigin);
    }
  });
});

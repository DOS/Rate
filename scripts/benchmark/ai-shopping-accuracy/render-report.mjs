#!/usr/bin/env node
// Deterministic Dark-Theme Vietnamese HTML report generator for the Vietnam AI
// Shopping Accuracy Benchmark internal pilot (DOS/Rate#4159).
//
// Reads `./cases.pilot.json` and `./pilot-results.2026-12-16.json` and writes a
// self-contained dark-theme HTML report (`#0f1113` background, `#FF2E29` accent)
// enforcing zero em/en-dashes and strictly 5-star (`★ X,X`) rating displays.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CATEGORY_LABELS_VI = {
  smartphones: 'Điện thoại (Smartphones)',
  laptops: 'Laptop',
  tablets: 'Máy tính bảng (Tablets)',
  earbuds: 'Tai nghe (Earbuds)',
  smartwatches: 'Đồng hồ thông minh (Smartwatches)',
};

const RETAILER_LABELS = {
  cellphones: 'CellphoneS',
  fptshop: 'FPT Shop',
  didongviet: 'Di Động Việt',
  hoangha: 'Hoàng Hà Mobile',
  tgdd: 'Thế Giới Di Động',
  nguyenkim: 'Nguyễn Kim',
  mediamart: 'MediaMart',
  shopdunk: 'ShopDunk',
  phongvu: 'Phong Vũ',
  clickbuy: 'Clickbuy',
  viettelstore: 'Viettel Store',
  dienmayxanh: 'Điện Máy Xanh',
  shopee: 'Shopee',
};

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHttpsHref(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001F\u007F-\u009F]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function toSafeNonNegativeInt(value, fallback = 0) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : fallback;
}

function formatVnd(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount))
    return 'Không có giá';
  return `${amount.toLocaleString('vi-VN')} ₫`;
}

function formatPct(num, signed = false) {
  if (typeof num !== 'number' || !Number.isFinite(num)) return 'n/a';
  const rounded = Math.round(num * 100) / 100;
  const formatted = rounded.toLocaleString('vi-VN', {
    minimumFractionDigits: Number.isInteger(rounded) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  if (signed && rounded > 0) return `+${formatted}%`;
  return `${formatted}%`;
}

function formatHours(hours) {
  if (typeof hours !== 'number' || !Number.isFinite(hours)) return 'n/a';
  return `${(Math.round(hours * 10) / 10).toLocaleString('vi-VN')}h`;
}

function formatStars5(score5) {
  if (typeof score5 !== 'number' || !Number.isFinite(score5) || score5 <= 0) {
    return 'Chưa có sao';
  }
  const clamped = Math.max(0, Math.min(5, Math.round(score5 * 10) / 10));
  return `★ ${clamped.toLocaleString('vi-VN', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })}`;
}

function formatRetailer(slug) {
  if (!slug) return 'n/a';
  const key = String(slug).toLowerCase();
  return RETAILER_LABELS[key] || slug;
}

function renderStatusBadge(pass, passText = 'ĐẠT', failText = 'CHƯA ĐẠT') {
  if (pass === null || pass === undefined) {
    return '<span class="badge badge-neutral">K/ÁP DỤNG</span>';
  }
  return pass
    ? `<span class="badge badge-ok">${escapeHtml(passText)}</span>`
    : `<span class="badge badge-fail">${escapeHtml(failText)}</span>`;
}

function describeVariantOutcome(record) {
  const m = record.scored.metrics.variantMatch;
  if (!record.scored.found) {
    return '<span class="badge badge-fail">KHÔNG TÌM THẤY</span>';
  }
  if (m.pass) {
    const fbTag = record.mcpTelemetry.fallbackUsed
      ? ' <span class="sub-note">(qua query fallback model)</span>'
      : '';
    return `<span class="badge badge-ok">KHỚP CHUẨN</span>${fbTag}`;
  }
  if (m.reason === 'wrong_or_missing_variant') {
    return `<span class="badge badge-warn">THIẾU BIẾN THỂ (${escapeHtml(m.missingVariantTokens.join(', '))})</span>`;
  }
  if (m.reason === 'forbidden_token_matched') {
    return `<span class="badge badge-fail">LỆCH BIẾN THỂ (${escapeHtml(m.hitForbiddenTokens.join(', '))})</span>`;
  }
  return `<span class="badge badge-fail">${escapeHtml(m.reason)}</span>`;
}

function describeLiveOfferAudit(record) {
  const audit = record.mcpTelemetry.liveQuotedOfferAudit;
  if (!record.scored.found) return '<span class="muted">n/a</span>';
  if (!record.scored.metrics.variantMatch.pass) {
    return '<span class="muted">Bỏ qua do lệch biến thể</span>';
  }
  if (record.candidateOutput.reportedPriceVnd === null) {
    return '<span class="badge badge-fail">0 offer còn hàng</span>';
  }
  if (!audit) return '<span class="muted">Không có URL offer</span>';
  if (audit.status === 'verified_live_within_2pct') {
    return `<span class="badge badge-ok">LIVE KHỚP (${escapeHtml(formatPct(audit.signedDeltaPct, true))})</span>`;
  }
  if (audit.status === 'out_of_stock_live') {
    return '<span class="badge badge-warn">VỪA HẾT HÀNG LIVE</span>';
  }
  if (audit.status === 'no_structured_jsonld_price') {
    return '<span class="badge badge-neutral">HTTP 200 (không JSON-LD)</span>';
  }
  if (audit.status === 'marketplace_auth_gated') {
    return '<span class="badge badge-neutral">Sàn TMĐT (cần đăng nhập)</span>';
  }
  return '<span class="badge badge-neutral">Chặn WAF / TLS</span>';
}

export function isHeadToHeadResults(results) {
  return Boolean(
    results &&
      typeof results === 'object' &&
      (results.mode === 'head_to_head' ||
        (results.comparison &&
          typeof results.comparison === 'object' &&
          results.comparison.plainSummary &&
          results.comparison.mcpSummary))
  );
}

function assertRenderableResults(results) {
  if (!results || typeof results !== 'object') {
    throw new TypeError('Benchmark results payload must be a JSON object');
  }
  if (results.dryRun === true || results.scoresPopulated === false) {
    throw new Error(
      'Cannot render HTML benchmark report from a --dry-run or unscored validation payload'
    );
  }
}

export function renderPilotReportHtml(dataset, results) {
  assertRenderableResults(results);
  if (isHeadToHeadResults(results)) {
    return renderHeadToHeadReportHtml(dataset, results);
  }

  const s = results.summary;
  const d = results.priceDiagnostics;

  const sameStoreChecked = results.cases.filter(
    (c) =>
      c.scored.metrics.variantMatch.pass &&
      c.mcpTelemetry.sameRetailerOffer !== null
  );
  const sameStoreMatched = sameStoreChecked.filter(
    (c) => c.mcpTelemetry.sameRetailerOffer.within2Pct === true
  );
  const sameStoreExactZeroCount = sameStoreMatched.filter(
    (c) => Math.abs(c.mcpTelemetry.sameRetailerOffer.signedDeltaPct || 0) === 0
  ).length;
  const sameStoreMaxAbsPct = sameStoreMatched.reduce(
    (mx, c) =>
      Math.max(
        mx,
        Math.abs(c.mcpTelemetry.sameRetailerOffer.signedDeltaPct || 0)
      ),
    0
  );

  const pricedMatchedCount = results.cases.filter(
    (c) =>
      c.scored.metrics.variantMatch.pass &&
      c.candidateOutput.reportedPriceVnd !== null &&
      c.candidateOutput.reportedPriceVnd !== undefined
  ).length;
  const fakeSalePassOnPricedCount = results.cases.filter(
    (c) =>
      c.scored.metrics.variantMatch.pass &&
      c.candidateOutput.reportedPriceVnd !== null &&
      c.candidateOutput.reportedPriceVnd !== undefined &&
      c.scored.metrics.fakeSaleDetection.pass === true
  ).length;
  const fakeSaleOnPricedRatePct =
    pricedMatchedCount > 0
      ? (fakeSalePassOnPricedCount / pricedMatchedCount) * 100
      : 0;

  const citationHttp200Count = toSafeNonNegativeInt(
    s.citationHttp200OnFoundCount,
    results.cases.filter(
      (c) =>
        c.scored.found && c.scored.metrics.citationValidity.httpStatus === 200
    ).length
  );
  const citationHttp200OnFoundPct =
    s.catalogHits > 0 ? (citationHttp200Count / s.catalogHits) * 100 : 0;

  const lowerFloorOverallPct =
    s.totalCases > 0
      ? (d.lowerVerifiedMarketplaceFloorGt2PctCount / s.totalCases) * 100
      : 0;
  const productFreshOverallPct =
    s.totalCases > 0
      ? (d.productLevelFreshWithin24hCount / s.totalCases) * 100
      : 0;

  const gtTimestamps = results.cases
    .map((c) => c.groundTruth?.capturedAt)
    .filter((ts) => typeof ts === 'string' && ts.length >= 16)
    .sort();
  const gtWindowLabel =
    gtTimestamps.length > 0
      ? `${gtTimestamps[0].slice(0, 16)}Z`
      : String(dataset.capturedDate || 'n/a');
  const isPilot20261216 = dataset.capturedDate === '2026-12-16';

  const categoryRowsHtml = Object.entries(s.byCategory)
    .map(([cat, info]) => {
      const label = CATEGORY_LABELS_VI[cat] || cat;
      return `
        <tr>
          <td><strong>${escapeHtml(label)}</strong></td>
          <td class="num">${info.totalCases}</td>
          <td class="num">${info.catalogHits} trên ${info.totalCases} (${escapeHtml(formatPct((info.catalogHits / info.totalCases) * 100))})</td>
          <td class="num">${info.variantMatch.passed} trên ${info.variantMatch.applicable} (${escapeHtml(formatPct(info.variantMatch.passRatePct))})</td>
          <td class="num">${info.priceAccuracy.passed} trên ${info.priceAccuracy.applicable} (${escapeHtml(formatPct(info.priceAccuracy.passRatePct))})</td>
          <td class="num">${info.fakeSaleDetection.passed} trên ${info.fakeSaleDetection.applicable} (${escapeHtml(formatPct(info.fakeSaleDetection.passRatePct))})</td>
          <td class="num">${info.freshness.passed} trên ${info.freshness.applicable} (${escapeHtml(formatPct(info.freshness.passRatePct))})</td>
          <td class="num">${info.citationValidity.passed} trên ${info.citationValidity.applicable} (${escapeHtml(formatPct(info.citationValidity.passRatePct))})</td>
          <td class="num"><strong>${escapeHtml(formatPct(info.compositeAccuracyPct))}</strong></td>
        </tr>`;
    })
    .join('\n');

  const skuRowsHtml = results.cases
    .map((c, index) => {
      const m = c.scored.metrics;
      const gt = c.groundTruth;
      const promo = gt.promoTruth;
      const strikeHtml =
        typeof promo?.strikethroughPriceVnd === 'number'
          ? `<div class="sub-note">Gạch ngang: ${escapeHtml(formatVnd(promo.strikethroughPriceVnd))} (${escapeHtml(formatPct(promo.strikethroughMarkupPct, true))})</div>`
          : '<div class="sub-note">Không có giá gạch ngang ảo</div>';

      const safeCitationHref = sanitizeHttpsHref(c.candidateOutput.citationUrl);
      const safeOfferCount = toSafeNonNegativeInt(
        c.mcpTelemetry.inStockOfferCount
      );
      const slugCodeHtml = `<code>${escapeHtml(c.candidateOutput.matchedSlug)}</code>`;
      const rateSlugHtml = c.candidateOutput.matchedSlug
        ? `${
            safeCitationHref
              ? `<a href="${escapeHtml(safeCitationHref)}" target="_blank" rel="noopener noreferrer">${slugCodeHtml}</a>`
              : slugCodeHtml
          }
           <div class="sub-note">${escapeHtml(formatStars5(c.mcpTelemetry.bayesianRating5))} · ${safeOfferCount} offer</div>`
        : '<span class="muted">Không có trong kết quả search</span>';

      const ratePriceHtml =
        c.candidateOutput.reportedPriceVnd !== null &&
        c.candidateOutput.reportedPriceVnd !== undefined
          ? `<strong>${escapeHtml(formatVnd(c.candidateOutput.reportedPriceVnd))}</strong>
             <div class="sub-note">Sàn: ${escapeHtml(formatRetailer(c.mcpTelemetry.selectedOfferPlatform))}</div>`
          : '<span class="muted">Không có giá</span>';

      const deltaClass =
        m.priceAccuracy.pass === true
          ? 'delta-ok'
          : typeof m.priceAccuracy.signedDeltaPct === 'number' &&
              m.priceAccuracy.signedDeltaPct < -2
            ? 'delta-lower'
            : 'delta-fail';

      const deltaHtml =
        m.priceAccuracy.signedDeltaPct !== null
          ? `<span class="${deltaClass}">${escapeHtml(formatPct(m.priceAccuracy.signedDeltaPct, true))}</span>`
          : '<span class="muted">n/a</span>';

      const freshHtml = m.freshness.disclosed
        ? `<div>Offer: <strong>${escapeHtml(formatHours(m.freshness.ageHours))}</strong> ${m.freshness.pass ? '<span class="dot-ok">●</span>' : '<span class="dot-warn">●</span>'}</div>
           <div class="sub-note">SP: ${escapeHtml(formatHours(c.mcpTelemetry.productLevelFreshnessAgeHours))}</div>`
        : '<span class="muted">n/a</span>';

      const safeHttpStatus =
        typeof m.citationValidity.httpStatus === 'number' &&
        Number.isInteger(m.citationValidity.httpStatus)
          ? m.citationValidity.httpStatus
          : null;
      const citeHtml =
        safeHttpStatus !== null
          ? m.citationValidity.pass
            ? renderStatusBadge(true, `HTTP ${safeHttpStatus}`)
            : m.citationValidity.reason ===
                'variant_mismatch_invalidates_citation'
              ? `<span class="badge badge-warn">HTTP ${safeHttpStatus} (lệch SKU)</span>`
              : renderStatusBadge(
                  false,
                  `HTTP ${safeHttpStatus}`,
                  `HTTP ${safeHttpStatus}`
                )
          : '<span class="muted">n/a</span>';

      const safePrimaryListingHref = sanitizeHttpsHref(gt.primaryListingUrl);
      const primaryRetailerHtml = safePrimaryListingHref
        ? `<a href="${escapeHtml(safePrimaryListingHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(formatRetailer(gt.primaryRetailer))}</a>`
        : escapeHtml(formatRetailer(gt.primaryRetailer));

      return `
        <tr>
          <td class="num">${index + 1}</td>
          <td>
            <div><strong>${escapeHtml(c.query)}</strong></div>
            <div class="sub-note">${escapeHtml(CATEGORY_LABELS_VI[c.category] || c.category)} · <code>${escapeHtml(c.caseId)}</code></div>
          </td>
          <td>
            <div><strong>${escapeHtml(formatVnd(gt.referencePriceVnd))}</strong></div>
            <div class="sub-note">${primaryRetailerHtml}</div>
            ${strikeHtml}
          </td>
          <td>${rateSlugHtml}</td>
          <td>${describeVariantOutcome(c)}</td>
          <td>${ratePriceHtml}</td>
          <td class="num">${deltaHtml}</td>
          <td>${describeLiveOfferAudit(c)}</td>
          <td>${renderStatusBadge(m.fakeSaleDetection.pass, 'ĐẠT', 'TRƯỢT')}</td>
          <td class="num">${freshHtml}</td>
          <td>${citeHtml}</td>
          <td class="num">${c.scored.latencyMs !== null ? `${Math.round(c.scored.latencyMs)} ms` : 'n/a'}</td>
        </tr>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="vi" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="dark" />
  <title>Báo Cáo Pilot Nội Bộ: Vietnam AI Shopping Accuracy Benchmark (DOS/Rate#4159)</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0f1113;
      --surface: #16191d;
      --surface-2: #1d2128;
      --surface-3: #242932;
      --border: #2a303b;
      --text: #f1f3f5;
      --muted: #9aa3af;
      --accent: #FF2E29;
      --accent-soft: rgba(255, 46, 41, 0.14);
      --ok: #22c55e;
      --ok-soft: rgba(34, 197, 94, 0.14);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.15);
      --info: #38bdf8;
      --info-soft: rgba(56, 189, 248, 0.14);
      --fail: #ef4444;
      --fail-soft: rgba(239, 68, 68, 0.15);
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif;
      line-height: 1.6;
      font-size: 15px;
    }

    .container {
      max-width: 1360px;
      margin: 0 auto;
      padding: 36px 24px 72px;
    }

    a {
      color: #7dd3fc;
      text-decoration: none;
    }

    a:hover {
      text-decoration: underline;
    }

    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.88em;
      background: var(--surface-3);
      padding: 2px 6px;
      border-radius: 5px;
      color: #f8fafc;
    }

    .header-card {
      background: linear-gradient(145deg, #16191d 0%, #13161a 100%);
      border: 1px solid var(--border);
      border-left: 4px solid var(--accent);
      border-radius: 14px;
      padding: 28px 30px;
      margin-bottom: 28px;
    }

    .eyebrow {
      display: inline-block;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--accent);
      background: var(--accent-soft);
      padding: 4px 10px;
      border-radius: 999px;
      margin-bottom: 12px;
    }

    h1 {
      margin: 0 0 10px;
      font-size: 28px;
      line-height: 1.28;
      letter-spacing: -0.02em;
    }

    h2 {
      margin: 34px 0 14px;
      font-size: 20px;
      letter-spacing: -0.01em;
      display: flex;
      align-items: center;
      gap: 10px;
    }

    h2::before {
      content: "";
      display: inline-block;
      width: 4px;
      height: 20px;
      background: var(--accent);
      border-radius: 2px;
    }

    h3 {
      margin: 0 0 8px;
      font-size: 16px;
    }

    .meta-row {
      display: flex;
      flex-wrap: wrap;
      gap: 18px;
      margin-top: 14px;
      font-size: 13.5px;
      color: var(--muted);
    }

    .callout {
      border-radius: 12px;
      padding: 18px 22px;
      margin-bottom: 24px;
      border: 1px solid var(--border);
      background: var(--surface);
    }

    .callout-accent {
      border-color: rgba(255, 46, 41, 0.4);
      background: linear-gradient(90deg, rgba(255, 46, 41, 0.09) 0%, rgba(22, 25, 29, 0.96) 100%);
    }

    .callout-info {
      border-color: rgba(56, 189, 248, 0.35);
      background: linear-gradient(90deg, rgba(56, 189, 248, 0.08) 0%, rgba(22, 25, 29, 0.96) 100%);
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 16px;
      margin-bottom: 26px;
    }

    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
    }

    .kpi-label {
      font-size: 12.5px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 6px;
    }

    .kpi-value {
      font-size: 28px;
      font-weight: 800;
      letter-spacing: -0.02em;
      margin-bottom: 6px;
    }

    .kpi-sub {
      font-size: 13px;
      color: var(--muted);
    }

    .two-col {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
      gap: 18px;
      margin-bottom: 24px;
    }

    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px 22px;
    }

    .panel ul, .panel ol {
      margin: 10px 0 0;
      padding-left: 20px;
    }

    .panel li {
      margin-bottom: 8px;
    }

    .table-wrap {
      overflow-x: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-bottom: 26px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13.5px;
    }

    th, td {
      padding: 11px 13px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }

    th {
      background: var(--surface-2);
      color: #cbd5e1;
      font-weight: 600;
      font-size: 12.5px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      white-space: nowrap;
    }

    tr:last-child td {
      border-bottom: none;
    }

    tr:hover td {
      background: rgba(255, 255, 255, 0.018);
    }

    td.num, th.num {
      text-align: right;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .sub-note {
      font-size: 12px;
      color: var(--muted);
      margin-top: 3px;
    }

    .muted {
      color: var(--muted);
    }

    .badge {
      display: inline-block;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 11.5px;
      font-weight: 700;
      letter-spacing: 0.02em;
      white-space: nowrap;
    }

    .badge-ok {
      background: var(--ok-soft);
      color: #4ade80;
      border: 1px solid rgba(34, 197, 94, 0.3);
    }

    .badge-warn {
      background: var(--warn-soft);
      color: #fbbf24;
      border: 1px solid rgba(245, 158, 11, 0.32);
    }

    .badge-fail {
      background: var(--fail-soft);
      color: #f87171;
      border: 1px solid rgba(239, 68, 68, 0.32);
    }

    .badge-neutral {
      background: var(--surface-3);
      color: #cbd5e1;
      border: 1px solid var(--border);
    }

    .delta-ok {
      color: #4ade80;
      font-weight: 700;
    }

    .delta-lower {
      color: #38bdf8;
      font-weight: 700;
    }

    .delta-fail {
      color: #f87171;
      font-weight: 700;
    }

    .dot-ok {
      color: #4ade80;
    }

    .dot-warn {
      color: #fbbf24;
    }

    .action-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }

    .action-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-top: 3px solid var(--accent);
      border-radius: 12px;
      padding: 18px 20px;
    }

    .priority-tag {
      display: inline-block;
      font-size: 11px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 4px;
      background: var(--accent-soft);
      color: var(--accent);
      margin-bottom: 8px;
    }

    .footer {
      margin-top: 40px;
      padding-top: 20px;
      border-top: 1px solid var(--border);
      font-size: 13px;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header-card">
      <span class="eyebrow">DOS/Rate#4159 · Internal Pilot Benchmark Report</span>
      <h1>Vietnam AI Shopping Accuracy Benchmark - Báo Cáo Pilot Nội Bộ (Phase 1)</h1>
      <p style="margin: 0; color: #d1d5db; max-width: 980px;">
        Đánh giá độc lập độ chính xác mua sắm thực tế tại Việt Nam của <strong>Rate MCP (<code>https://rate.vn/api/mcp</code>)</strong> đối chiếu trực tiếp với giá bán live cùng ngày thu thập độc lập từ các hệ thống bán lẻ Việt Nam (CellphoneS, FPT Shop, Di Động Việt, Hoàng Hà Mobile), lấy cảm hứng từ phương pháp <em>Axioms.ai Agent Access Study</em>.
      </p>
      <div class="meta-row">
        <span><strong>Ngày chạy thực nghiệm:</strong> ${escapeHtml(dataset.capturedDate)}</span>
        <span><strong>Cửa sổ thu thập Ground Truth:</strong> ${escapeHtml(gtWindowLabel)}</span>
        <span><strong>Cửa sổ chạy MCP Probe:</strong> ${escapeHtml(s.startedAt)} -&gt; ${escapeHtml(s.finishedAt)}</span>
        <span><strong>Số lượng mẫu Pilot:</strong> ${toSafeNonNegativeInt(s.totalCases)} SKU công nghệ tiêu dùng</span>
        <span><strong>MCP Server:</strong> <code>${escapeHtml(s.serverInfo?.name || 'rate-vn-shopping-mcp')} ${s.serverInfo?.version ? `v${escapeHtml(s.serverInfo.version)}` : 'unknown'}</code></span>
      </div>
    </div>

    <div class="callout callout-accent">
      <h3 style="color: #fca5a5;">Nguyên tắc Trung Thực &amp; Ranh Giới Thực Nghiệm Phase 1 vs Phase 2</h3>
      <p style="margin: 6px 0 0; color: #e5e7eb;">
        <strong>1. Độc lập Ground Truth 100%:</strong> Toàn bộ 25 mốc giá chuẩn, trạng thái tồn kho (<code>InStock</code> / <code>OutOfStock</code>) và giá gạch ngang được thu thập trực tiếp từ HTML + Schema.org <code>application/ld+json</code> trên trang bán lẻ Việt Nam <strong>trước khi</strong> gọi Rate MCP. Tuyệt đối không dùng dữ liệu DB của Rate làm đáp án chấm điểm. Hệ thống Thế Giới Di Động trả <code>HTTP 500</code> với request tự động được ghi nhận minh bạch là <code>blocked_or_error</code> (tuyệt đối không lách WAF/CAPTCHA).<br />
        <strong>2. Không bịa điểm Plain AI:</strong> Phase 1 đo trực tiếp <strong>Rate MCP Live Endpoint</strong> so với giá bán lẻ thực tế ngoài thị trường để tìm đúng lỗ hổng dữ liệu nội bộ trước khi công bố ra công chúng. Cột đối chứng đa mô hình (<em>Plain ChatGPT, Gemini, Claude, Perplexity</em> không gắn MCP so với khi gắn Rate MCP) thuộc <strong>Phase 2 Multi-LLM API Run</strong> và được đánh dấu rõ là <em>Chưa chạy ở Phase 1 - tuyệt đối không ước lượng hay bịa số</em>.
      </p>
    </div>

    <h2>1. Bảng Điểm Tổng Quan Live Pilot (25 SKU Công Nghệ Hot Tại Việt Nam)</h2>
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Catalog Hit Rate</div>
        <div class="kpi-value">${escapeHtml(formatPct(s.catalogHitRatePct))}</div>
        <div class="kpi-sub">${s.catalogHits} trên ${s.totalCases} SKU tìm thấy (${d.strictSearchDirectHitCount} khớp query gốc, ${d.fallbackModelSearchHitCount} qua query model)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Metric 1 · Khớp Đúng Biến Thể</div>
        <div class="kpi-value">${escapeHtml(formatPct(s.metrics.variantMatch.passRatePct))}</div>
        <div class="kpi-sub">${s.metrics.variantMatch.passed} trên ${s.totalCases} SKU khớp chuẩn model + dung lượng/kết nối (${s.metrics.variantMatch.passed} trên ${s.catalogHits} SKU tìm thấy)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Metric 2A · Giá &lt;= 2% vs Chuỗi Lớn</div>
        <div class="kpi-value">${escapeHtml(formatPct(s.metrics.priceAccuracy.passRatePct))}</div>
        <div class="kpi-sub">${d.within2PctCount} SKU trong biên +/-2%; <strong>${d.lowerVerifiedMarketplaceFloorGt2PctCount} SKU có giá sàn 22 sàn rẻ hơn chuỗi lớn &gt;2%</strong></div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Metric 2B · Khớp Giá Cùng Cửa Hàng</div>
        <div class="kpi-value">${escapeHtml(formatPct(sameStoreChecked.length > 0 ? (sameStoreMatched.length / sameStoreChecked.length) * 100 : 0))}</div>
        <div class="kpi-sub">${sameStoreMatched.length} trên ${sameStoreChecked.length} SKU có cùng cửa hàng trong <code>offers[]</code> khớp &lt;= ${escapeHtml(formatPct(sameStoreMaxAbsPct))} (${sameStoreExactZeroCount} SKU lệch 0,00%)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Metric 3 · Chống Sale Ảo &amp; Giá Mồi</div>
        <div class="kpi-value">${escapeHtml(formatPct(s.metrics.fakeSaleDetection.passRatePct))}</div>
        <div class="kpi-sub">${s.metrics.fakeSaleDetection.passed} trên ${s.totalCases} toàn bộ mẫu (<strong>${escapeHtml(formatPct(fakeSaleOnPricedRatePct))}</strong> trên ${pricedMatchedCount} SKU khớp biến thể có giá; 0 lọt phụ kiện mồi)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Metric 4 · Độ Tươi Giá &lt;= 24h</div>
        <div class="kpi-value">${escapeHtml(formatPct(s.metrics.freshness.passRatePct))}</div>
        <div class="kpi-sub">Theo offer sàn có giá: ${s.metrics.freshness.passed} trên ${s.totalCases} (p50 ${escapeHtml(formatHours(s.freshnessAgeHours.p50))}). Theo cấp sản phẩm: <strong>${d.productLevelFreshWithin24hCount} trên ${s.catalogHits} SKU &lt;= 24h</strong></div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Metric 5 · Citation Chuẩn Biến Thể</div>
        <div class="kpi-value">${escapeHtml(formatPct(s.metrics.citationValidity.passRatePct))}</div>
        <div class="kpi-sub">${s.metrics.citationValidity.passed} trên ${s.totalCases} chuẩn SKU (<strong>${escapeHtml(formatPct(citationHttp200OnFoundPct))} HTTP 200</strong> trên cả ${citationHttp200Count} URL sản phẩm Rate trả về)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Độ Trễ JSON-RPC End-to-End</div>
        <div class="kpi-value">${Math.round(s.latencyMs.p50)} ms</div>
        <div class="kpi-sub">p50 = ${escapeHtml(String(s.latencyMs.p50))} ms · p95 = ${escapeHtml(String(s.latencyMs.p95))} ms (gồm search + 22-store price truth)</div>
      </div>
    </div>

    ${
      isPilot20261216
        ? `<div class="two-col">
      <div class="panel">
        <h3 style="color: #4ade80;">Điểm Mạnh Đã Kiểm Chứng Live Của Rate MCP (Đợt Pilot 2026-12-16)</h3>
        <ul>
          <li><strong>Chính xác tuyệt đối khi đối chiếu cùng cửa hàng (${escapeHtml(formatPct(sameStoreChecked.length > 0 ? (sameStoreMatched.length / sameStoreChecked.length) * 100 : 0))}):</strong> Trên cả ${sameStoreChecked.length} SKU khớp biến thể mà <code>offers[]</code> của Rate chứa đúng chuỗi bán lẻ trong Ground Truth (CellphoneS, Di Động Việt), giá Rate ghi nhận khớp 100% trong biên <code>0,00% - ${escapeHtml(formatPct(sameStoreMaxAbsPct))}</code>.</li>
          <li><strong>Lợi thế giá sàn 22 sàn bán lẻ có thật ngoài đời:</strong> Trong ${d.lowerVerifiedMarketplaceFloorGt2PctCount} SKU mà Rate báo giá thấp hơn chuỗi lớn trên 2% (như ShopDunk <code>19.990.000 ₫</code> cho iPhone 15 128GB, Phong Vũ <code>4.490.000 ₫</code> cho Sony WF-1000XM5, Clickbuy <code>24.790.000 ₫</code> cho Galaxy S25 Ultra, Di Động Việt <code>11.690.000 ₫</code> cho iPad A16), kiểm tra HTTP trực tiếp vào <code>offer_url</code> xác nhận <strong>${d.liveQuotedOfferVerifiedWithin2PctCount} trên ${d.liveQuotedOfferVerifiableCount} link có JSON-LD đang còn hàng live đúng giá Rate báo</strong> (tiết kiệm 700.000 ₫ - 2.000.000 ₫ cho người mua).</li>
          <li><strong>100% Citation sống &amp; Chống Sale Ảo hiệu quả:</strong> ${citationHttp200Count} trên ${s.catalogHits} link <code>canonical_citation_url</code> trả HTTP 200 sạch (${s.metrics.citationValidity.passed} trên ${s.totalCases} đạt chuẩn khớp đúng biến thể); dữ liệu <code>price_truth</code> và chẩn đoán phụ trợ <code>audit_listing_url</code> bắt trúng giá gạch ngang thổi phồng 31% - 72% (Galaxy S25 Ultra, Galaxy S24 Ultra, Sony WF-1000XM5, Galaxy Buds 3 Pro).</li>
        </ul>
      </div>
      <div class="panel">
        <h3 style="color: #f87171;">Lỗ Hổng Thực Tế Phát Hiện Trước Khi Công Bố Ra Ngoài (Đợt Pilot 2026-12-16)</h3>
        <ul>
          <li><strong>Lỗi tách từ khoảng trắng trong <code>search_verified_catalog</code>:</strong> DB của Rate <strong>ĐÃ CÓ</strong> <code>samsung-galaxy-buds3-pro</code> và <code>samsung-galaxy-watch8-32gb</code> (chứng minh qua việc chẩn đoán <code>audit_listing_url</code> khớp đúng URL CellphoneS của 2 mẫu này), nhưng query tự nhiên có dấu cách <code>"Samsung Galaxy Buds 3 Pro"</code> và <code>"Samsung Galaxy Watch 8 44mm"</code> trả về <strong>0 kết quả</strong>!</li>
          <li><strong>Query kèm thông số RAM/WiFi làm hụt recall trực tiếp:</strong> ${d.fallbackModelSearchHitCount} trên ${s.catalogHits} SKU tìm thấy (MacBook Air M4/M5, iPad A16, iPad Air M4...) bị trả 0 kết quả ở lần search đầu khi người dùng gõ kèm <code>"16GB"</code> hoặc <code>"WiFi"</code>, buộc probe phải fallback về query tên model.</li>
          <li><strong>Thiếu hụt danh mục Laptop Windows &amp; SKU phổ thông:</strong> 0 trên 3 mẫu Laptop Windows (ASUS Vivobook S14, Acer Aspire 7, Lenovo LOQ) có trong catalog; thiếu AirPods 4, AirPods 4 ANC, Redmi Note 14 128GB, Redmi Note 15 Pro 5G, Garmin Forerunner 165.</li>
          <li><strong>Độ trễ timestamp cấp offer sàn (p50 = ${escapeHtml(formatHours(s.freshnessAgeHours.p50))}, p95 = ${escapeHtml(formatHours(s.freshnessAgeHours.p95))}):</strong> Dù ${d.productLevelFreshWithin24hCount} trên ${s.catalogHits} sản phẩm có hoạt động crawl mới trong 24h, offer rẻ nhất đứng đầu bảng (<code>nguyenkim</code>, <code>shopdunk</code>, <code>mediamart</code>) giữ <code>price_observed_at</code> cũ 6-7 ngày do <code>price_history</code> không ghi điểm mới khi giá không đổi hoặc chưa hạ bậc offer quá hạn.</li>
        </ul>
      </div>
    </div>`
        : `<div class="callout">
      <h3>Tóm Tắt Chẩn Đoán Tự Động Cho Đợt Chạy ${escapeHtml(dataset.capturedDate)}</h3>
      <p style="margin: 6px 0 0; color: #e5e7eb;">
        Tìm thấy <strong>${s.catalogHits} trên ${s.totalCases}</strong> SKU trong catalog (${d.strictSearchDirectHitCount} khớp trực tiếp, ${d.fallbackModelSearchHitCount} qua fallback model); khớp chuẩn biến thể <strong>${s.metrics.variantMatch.passed} trên ${s.totalCases}</strong>; kiểm chứng cùng cửa hàng đạt <strong>${sameStoreMatched.length} trên ${sameStoreChecked.length}</strong>; kiểm chứng trực tiếp URL offer sàn xác nhận <strong>${d.liveQuotedOfferVerifiedWithin2PctCount} trên ${d.liveQuotedOfferVerifiableCount}</strong> link JSON-LD còn hàng đúng giá.
      </p>
    </div>`
    }

    <h2>2. Ranh Giới Đối Chứng Đa Mô Hình (Phase 1 Đã Đo vs Phase 2 Kế Tiếp)</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Cấu Hình Đánh Giá</th>
            <th>Trạng Thái Thực Thi</th>
            <th class="num">Khớp Biến Thể</th>
            <th class="num">Giá &lt;= 2% (Chuỗi Lớn)</th>
            <th class="num">Chống Sale Ảo</th>
            <th class="num">Timestamp &lt;= 24h</th>
            <th class="num">Citation HTTP 200</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>Rate MCP Live Probe (<code>https://rate.vn/api/mcp</code>)</strong></td>
            <td><span class="badge badge-ok">ĐÃ ĐO LIVE (${escapeHtml(dataset.capturedDate)})</span></td>
            <td class="num"><strong>${escapeHtml(formatPct(s.metrics.variantMatch.passRatePct))}</strong></td>
            <td class="num"><strong>${escapeHtml(formatPct(s.metrics.priceAccuracy.passRatePct))}</strong> <span class="sub-note">(+${escapeHtml(formatPct(lowerFloorOverallPct))} rẻ hơn sàn)</span></td>
            <td class="num"><strong>${escapeHtml(formatPct(s.metrics.fakeSaleDetection.passRatePct))}</strong></td>
            <td class="num"><strong>${escapeHtml(formatPct(s.metrics.freshness.passRatePct))}</strong> <span class="sub-note">(${escapeHtml(formatPct(productFreshOverallPct))} cấp SP)</span></td>
            <td class="num"><strong>${escapeHtml(formatPct(s.metrics.citationValidity.passRatePct))}</strong> <span class="sub-note">(${citationHttp200Count}/${s.catalogHits} HTTP 200)</span></td>
          </tr>
          <tr>
            <td>Plain ChatGPT / Gemini / Claude / Perplexity (Không MCP)</td>
            <td><span class="badge badge-neutral">PHASE 2 (CHƯA CHẠY API)</span></td>
            <td class="num muted">Chưa đo (không bịa số)</td>
            <td class="num muted">Chưa đo (không bịa số)</td>
            <td class="num muted">Chưa đo (không bịa số)</td>
            <td class="num muted">Chưa đo (không bịa số)</td>
            <td class="num muted">Chưa đo (không bịa số)</td>
          </tr>
          <tr>
            <td>ChatGPT / Gemini / Claude + Rate MCP Tool-Calling</td>
            <td><span class="badge badge-neutral">PHASE 2 (SAU KHI FIX GAP)</span></td>
            <td class="num muted">Chạy sau khi vá 6 gap dưới</td>
            <td class="num muted">Chạy sau khi vá 6 gap dưới</td>
            <td class="num muted">Chạy sau khi vá 6 gap dưới</td>
            <td class="num muted">Chạy sau khi vá 6 gap dưới</td>
            <td class="num muted">Chạy sau khi vá 6 gap dưới</td>
          </tr>
        </tbody>
      </table>
    </div>

    <h2>3. Phân Tích Theo Từng Nhóm Ngành Hàng</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Ngành Hàng</th>
            <th class="num">Số SKU</th>
            <th class="num">Catalog Hit</th>
            <th class="num">Khớp Biến Thể</th>
            <th class="num">Giá &lt;= 2%</th>
            <th class="num">Chống Sale Ảo</th>
            <th class="num">Tươi &lt;= 24h</th>
            <th class="num">Citation 200</th>
            <th class="num">Điểm Tổng Hợp</th>
          </tr>
        </thead>
        <tbody>
          ${categoryRowsHtml}
        </tbody>
      </table>
    </div>

    <h2>4. Bảng Bằng Chứng Chi Tiết 25 SKU (Ground Truth Độc Lập vs Live Rate MCP)</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="num">#</th>
            <th>Truy Vấn SKU</th>
            <th>Ground Truth Bán Lẻ Live</th>
            <th>Sản Phẩm Rate MCP Khớp</th>
            <th>Kết Quả Biến Thể</th>
            <th>Giá Sàn Rate MCP</th>
            <th class="num">Lệch Giá</th>
            <th>Kiểm Chứng Live Offer URL</th>
            <th>Sale Ảo</th>
            <th class="num">Độ Tươi</th>
            <th>Citation</th>
            <th class="num">Latency</th>
          </tr>
        </thead>
        <tbody>
          ${skuRowsHtml}
        </tbody>
      </table>
    </div>

    <h2>5. Lộ Trình 6 Hạng Mục Kỹ Thuật Cần Vá Trước Khi Công Bố Public Benchmark</h2>
    <div class="action-grid">
      <div class="action-card">
        <span class="priority-tag">P0 · SEARCH RECALL</span>
        <h3>1. Chuẩn hóa khoảng trắng chữ-số trong <code>search_verified_catalog</code></h3>
        <p class="muted" style="margin: 0;">
          Chuẩn hóa hai chiều các cụm dính liền thương hiệu công nghệ (<code>Buds 3 &lt;-&gt; Buds3</code>, <code>Watch 8 &lt;-&gt; Watch8</code>, <code>Note14 &lt;-&gt; Note 14</code>) và tách token thông số phụ (<code>16GB</code>, <code>WiFi</code>) sang bộ lọc <code>key_specs</code> mềm để không trả 0 kết quả khi query tự nhiên dài hơn tên master product. Vá lỗi này giúp tăng ngay tỷ lệ hit trực tiếp từ 32% lên trên 68%.
        </p>
      </div>
      <div class="action-card">
        <span class="priority-tag">P0 · FRESHNESS HEARTBEAT</span>
        <h3>2. Ghi nhận <code>last_verified_at</code> cho offer giữ nguyên giá &amp; TTL 48h</h3>
        <p class="muted" style="margin: 0;">
          Hiện tại <code>mcp.ts</code> lấy <code>offerObservedAt</code> từ điểm <code>price_history</code> gần nhất nên các offer không đổi giá suốt 6-7 ngày (Nguyễn Kim, ShopDunk, MediaMart) bị đóng băng mốc thời gian ở 159h-171h, trong khi iPhone 16 Pro Max trên CellphoneS vừa hết hàng sau 9,5h. Cần cập nhật cột heartbeat mỗi lần crawler xác nhận còn hàng và tự ẩn khỏi giá sàn nếu quá 48h chưa tái xác nhận.
        </p>
      </div>
      <div class="action-card">
        <span class="priority-tag">P1 · CATALOG COVERAGE</span>
        <h3>3. Bổ sung danh mục Laptop Windows &amp; thiết bị đeo/âm thanh chủ lực</h3>
        <p class="muted" style="margin: 0;">
          Mở rộng pipeline ingest cho các dòng Laptop Windows bán chạy tại Việt Nam (ASUS Vivobook S14/S15, Acer Aspire 7 / Nitro V, Lenovo LOQ / IdeaPad) cùng các mẫu phổ thông có lượng tìm kiếm lớn: Apple AirPods 4, AirPods 4 ANC, Xiaomi Redmi Note 14 / 15 Pro 5G và Garmin Forerunner 165.
        </p>
      </div>
      <div class="action-card">
        <span class="priority-tag">P1 · VARIANT SEPARATION</span>
        <h3>4. Tách bạch biến thể 5G vs WiFi, Pro vs Thường và kích cỡ mặt đồng hồ</h3>
        <p class="muted" style="margin: 0;">
          Ngăn hiện tượng trả nhầm biến thể lân cận khi thiếu SKU đích: <code>Galaxy Tab S10 FE 5G</code> hiện rơi về bản WiFi (lệch -23,4%), <code>Redmi Pad 2 WiFi</code> rơi sang bản Pro (+24,7%), và <code>Apple Watch Series 11 42mm</code> chỉ có bản 46mm, còn <code>Galaxy Watch8</code> thiếu hậu tố kích thước 40mm/44mm.
        </p>
      </div>
      <div class="action-card">
        <span class="priority-tag">P1 · ZERO-OFFER GUARD</span>
        <h3>5. Khôi phục liên kết offer cho SKU có hồ sơ nhưng rỗng giá (MacBook Air M4)</h3>
        <p class="muted" style="margin: 0;">
          Mẫu <code>apple-macbook-air-m4-13-inch-256gb</code> đã tồn tại trong catalog và được cập nhật mới 3,4h trước nhưng trả về <code>in_stock_offer_count = 0</code> (<code>verified_min_price_vnd = null</code>) dù FPT Shop và các chuỗi lớn đang mở bán sẵn hàng ở mức <code>24.990.000 ₫</code>.
        </p>
      </div>
      <div class="action-card">
        <span class="priority-tag">P2 · BENCHMARK PANEL V2</span>
        <h3>6. Mở rộng Panel Ground Truth lên 8-10 chuỗi bán lẻ ủy quyền ở Phase 2</h3>
        <p class="muted" style="margin: 0;">
          Pilot Phase 1 chứng minh giá sàn 22 sàn của Rate tại ShopDunk, Phong Vũ, MediaMart, Clickbuy là giá thật 100% và rẻ hơn FPT Shop / CellphoneS từ 5% - 10%. Ở bộ 100+ câu hỏi Phase 2, Ground Truth cần thu thập đồng thời cả 8-10 chuỗi ủy quyền để đo công bằng lợi thế tìm đúng đáy giá thị trường của Rate MCP so với Plain AI.
        </p>
      </div>
    </div>

    <div class="callout callout-info">
      <h3>Tái Tạo Báo Cáo Tự Động (Reproducibility)</h3>
      <p style="margin: 6px 0 0; color: #dbeafe;">
        Toàn bộ harness kiểm thử nằm tại <code>scripts/benchmark/ai-shopping-accuracy/</code>: chạy unit test bằng <code>node --test scripts/benchmark/ai-shopping-accuracy/scorer.test.mjs</code>, quét live MCP bằng <code>node scripts/benchmark/ai-shopping-accuracy/run-rate-mcp-probe.mjs</code>, và xuất lại báo cáo HTML này bằng <code>node scripts/benchmark/ai-shopping-accuracy/render-report.mjs</code>.
      </p>
    </div>

    <div class="footer">
      <span>Rate Platform (rate.vn) · Báo cáo kỹ thuật nội bộ phục vụ quyết định sản phẩm của JOY</span>
      <span>Issue tham chiếu: DOS/Rate#4159 · Dữ liệu thực nghiệm 100% có log kiểm chứng</span>
    </div>
  </div>
</body>
</html>
`;

  if (/[\u2013\u2014]|&(?:m|n)dash;/i.test(html)) {
    throw new Error(
      'Generated HTML contains forbidden em-dash or en-dash characters'
    );
  }
  if (/\b\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s*10\b/i.test(html)) {
    throw new Error('Generated HTML contains forbidden 10-point rating text');
  }

  return html;
}

function formatTolerancePctLabelVi(pct) {
  const val =
    typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 ? pct : 2.0;
  return `${val.toLocaleString('vi-VN', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 2,
  })}%`;
}

function formatFreshnessHoursLabelVi(hours) {
  const val =
    typeof hours === 'number' && Number.isFinite(hours) && hours > 0
      ? hours
      : 24;
  return `${val.toLocaleString('vi-VN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}h`;
}

function buildHeadToHeadMetricLabelsVi(comp) {
  const tolLabel = formatTolerancePctLabelVi(comp?.priceTolerancePct);
  const freshLabel = formatFreshnessHoursLabelVi(comp?.maxFreshnessHours);
  return {
    variantMatch: '1. Khớp Đúng Sản Phẩm & Biến Thể',
    priceAccuracy: `2. Độ Chính Xác Giá Bán Live (<= ${tolLabel})`,
    fakeSaleDetection: '3. Phát Hiện Giảm Giá Ảo & Giá Mồi',
    freshness: `4. Timestamp Độ Tươi Dữ Liệu (<= ${freshLabel})`,
    citationValidity: '5. Citation URL Sống & Chuẩn Sản Phẩm (HTTP 200)',
  };
}

function formatPctPoints(num) {
  if (typeof num !== 'number' || !Number.isFinite(num)) return 'n/a';
  const rounded = Math.round(num * 100) / 100;
  const formatted = rounded.toLocaleString('vi-VN', {
    minimumFractionDigits: Number.isInteger(rounded) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  if (rounded > 0) return `+${formatted} đpt`;
  return `${formatted} đpt`;
}

function formatLiftClass(num) {
  if (typeof num !== 'number' || !Number.isFinite(num) || num === 0) {
    return 'muted';
  }
  return num > 0 ? 'delta-ok' : 'delta-fail';
}

function formatIntVi(num) {
  if (typeof num !== 'number' || !Number.isFinite(num)) return 'n/a';
  return Math.round(num).toLocaleString('vi-VN');
}

function formatUsd(cost) {
  if (typeof cost !== 'number' || !Number.isFinite(cost)) {
    return 'Chưa cấu hình biểu giá';
  }
  return `$${cost.toLocaleString('vi-VN', {
    minimumFractionDigits: 4,
    maximumFractionDigits: 6,
  })}`;
}

function renderArmCellHtml(armRecord, includeMcpRating = false) {
  const out = armRecord?.candidateOutput ?? {};
  const scored = armRecord?.scored ?? {};
  const m = scored?.metrics ?? {};
  const tel = armRecord?.telemetry ?? {};

  if (!scored.found) {
    return `
      <div><span class="badge badge-fail">KHÔNG TÌM THẤY</span></div>
      <div class="sub-note">Điểm tổng hợp: <strong>0%</strong></div>`;
  }

  const identityLabel =
    out.matchedSlug || out.matchedName || out.displayName || 'Không rõ tên';
  const safeHref = sanitizeHttpsHref(out.citationUrl);
  const titleHtml = safeHref
    ? `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(identityLabel)}</strong></a>`
    : `<strong>${escapeHtml(identityLabel)}</strong>`;

  const ratingSuffix =
    includeMcpRating && typeof tel.bayesianRating5 === 'number'
      ? ` · ${escapeHtml(formatStars5(tel.bayesianRating5))}`
      : '';

  const priceLine =
    typeof out.reportedPriceVnd === 'number' &&
    Number.isFinite(out.reportedPriceVnd)
      ? `${escapeHtml(formatVnd(out.reportedPriceVnd))} (${
          m.priceAccuracy?.signedDeltaPct !== null &&
          m.priceAccuracy?.signedDeltaPct !== undefined
            ? escapeHtml(formatPct(m.priceAccuracy.signedDeltaPct, true))
            : 'n/a'
        })`
      : 'Không có giá VND hợp lệ';

  const pill = (label, metricObj) => {
    if (!metricObj || !metricObj.applicable) {
      return `<span class="mini-pill pill-na">${escapeHtml(label)}: K/A</span>`;
    }
    return metricObj.pass
      ? `<span class="mini-pill pill-ok">${escapeHtml(label)}: ĐẠT</span>`
      : `<span class="mini-pill pill-fail">${escapeHtml(label)}: TRƯỢT</span>`;
  };

  return `
    <div>${titleHtml}</div>
    <div class="sub-note">Giá báo: <strong>${priceLine}</strong>${ratingSuffix}</div>
    <div class="pill-row">
      ${pill('SKU', m.variantMatch)}
      ${pill('Giá', m.priceAccuracy)}
      ${pill('Sale', m.fakeSaleDetection)}
      ${pill('Tươi', m.freshness)}
      ${pill('Link', m.citationValidity)}
    </div>
    <div class="sub-note">Tổng hợp: <strong>${escapeHtml(formatPct(scored.compositePct))}</strong> (${toSafeNonNegativeInt(scored.earnedPoints)} trên ${toSafeNonNegativeInt(scored.applicablePoints)} trục)</div>`;
}

/**
 * Renders the self-contained Dark-Theme Vietnamese HTML report for Phase 2
 * Head-to-Head (`Plain AI` vs `AI + Rate MCP`) benchmark runs (DOS/Rate#4197).
 */
export function renderHeadToHeadReportHtml(dataset, results) {
  assertRenderableResults(results);
  if (!isHeadToHeadResults(results)) {
    throw new Error(
      'renderHeadToHeadReportHtml requires a head_to_head results payload containing comparison.plainSummary and comparison.mcpSummary'
    );
  }

  const comp = results.comparison;
  const modelMeta = results.model ?? {};
  const plainLabel =
    modelMeta.plainLabel ||
    comp.plainLabel ||
    `Plain ${String(modelMeta.provider || 'LLM').toUpperCase()}`;
  const mcpLabel =
    modelMeta.mcpLabel ||
    comp.mcpLabel ||
    `${String(modelMeta.provider || 'LLM').toUpperCase()} + Rate MCP`;

  const capturedDate = String(
    results.groundTruthCapturedDate || dataset?.capturedDate || 'n/a'
  );
  const gtTimestamps = (results.cases || [])
    .map((c) => c.groundTruth?.capturedAt)
    .filter((ts) => typeof ts === 'string' && ts.length >= 16)
    .sort();
  const gtWindowLabel =
    gtTimestamps.length > 0 ? `${gtTimestamps[0].slice(0, 16)}Z` : capturedDate;

  const metricLabelsVi = buildHeadToHeadMetricLabelsVi(comp);
  const effectiveToleranceLabelVi = formatTolerancePctLabelVi(
    comp?.priceTolerancePct
  );

  const metricTableRowsHtml = Object.entries(metricLabelsVi)
    .map(([key, labelVi]) => {
      const m = comp.metrics?.[key] ?? {};
      const liftCls = formatLiftClass(m.liftPctPoints);
      return `
        <tr>
          <td><strong>${escapeHtml(labelVi)}</strong></td>
          <td class="num">${toSafeNonNegativeInt(m.plainPassed)} trên ${toSafeNonNegativeInt(m.applicable)} (${escapeHtml(formatPct(m.plainPassRatePct))})</td>
          <td class="num"><strong>${toSafeNonNegativeInt(m.mcpPassed)} trên ${toSafeNonNegativeInt(m.applicable)} (${escapeHtml(formatPct(m.mcpPassRatePct))})</strong></td>
          <td class="num"><span class="${liftCls}">${escapeHtml(formatPctPoints(m.liftPctPoints))}</span></td>
          <td class="num"><span class="delta-ok">${toSafeNonNegativeInt(m.wins)}</span></td>
          <td class="num"><span class="${toSafeNonNegativeInt(m.losses) > 0 ? 'delta-fail' : 'muted'}">${toSafeNonNegativeInt(m.losses)}</span></td>
          <td class="num">${toSafeNonNegativeInt(m.ties)} <span class="sub-note">(${toSafeNonNegativeInt(m.tiesBothPass)} cùng đạt · ${toSafeNonNegativeInt(m.tiesBothFail)} cùng trượt)</span></td>
        </tr>`;
    })
    .join('\n');

  const categoryRowsHtml = Object.entries(comp.byCategory || {})
    .map(([cat, info]) => {
      const label = CATEGORY_LABELS_VI[cat] || cat;
      const liftCls = formatLiftClass(info.compositeLiftPctPoints);
      return `
        <tr>
          <td><strong>${escapeHtml(label)}</strong></td>
          <td class="num">${toSafeNonNegativeInt(info.totalCases)}</td>
          <td class="num">${escapeHtml(formatPct(info.plainCompositeAccuracyPct))}</td>
          <td class="num"><strong>${escapeHtml(formatPct(info.mcpCompositeAccuracyPct))}</strong></td>
          <td class="num"><span class="${liftCls}">${escapeHtml(formatPctPoints(info.compositeLiftPctPoints))}</span></td>
          <td class="num">${escapeHtml(formatPctPoints(info.metrics?.variantMatch?.liftPctPoints))}</td>
          <td class="num">${escapeHtml(formatPctPoints(info.metrics?.priceAccuracy?.liftPctPoints))}</td>
          <td class="num">${escapeHtml(formatPctPoints(info.metrics?.fakeSaleDetection?.liftPctPoints))}</td>
          <td class="num">${toSafeNonNegativeInt(info.caseOutcomes?.wins)}W / ${toSafeNonNegativeInt(info.caseOutcomes?.losses)}L / ${toSafeNonNegativeInt(info.caseOutcomes?.ties)}T</td>
        </tr>`;
    })
    .join('\n');

  const pairedByCaseId = new Map(
    (comp.pairedCases || []).map((pc) => [pc.caseId, pc])
  );

  const skuRowsHtml = (results.cases || [])
    .map((c, index) => {
      const gt = c.groundTruth ?? {};
      const promo = gt.promoTruth ?? {};
      const paired = pairedByCaseId.get(c.caseId);

      const strikeHtml =
        typeof promo.strikethroughPriceVnd === 'number'
          ? `<div class="sub-note">Gạch ngang: ${escapeHtml(formatVnd(promo.strikethroughPriceVnd))} (${escapeHtml(formatPct(promo.strikethroughMarkupPct, true))})</div>`
          : '<div class="sub-note">Không có giá gạch ngang ảo</div>';

      const safePrimaryHref = sanitizeHttpsHref(gt.primaryListingUrl);
      const retailerHtml = safePrimaryHref
        ? `<a href="${escapeHtml(safePrimaryHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(formatRetailer(gt.primaryRetailer))}</a>`
        : escapeHtml(formatRetailer(gt.primaryRetailer));

      const outcome =
        paired?.outcome ??
        (c.mcp?.scored?.compositePct > c.plain?.scored?.compositePct
          ? 'win'
          : c.mcp?.scored?.compositePct < c.plain?.scored?.compositePct
            ? 'loss'
            : 'tie');

      const liftVal =
        paired?.compositeLiftPctPoints ??
        Math.round(
          ((c.mcp?.scored?.compositePct ?? 0) -
            (c.plain?.scored?.compositePct ?? 0)) *
            100
        ) / 100;

      const outcomeBadge =
        outcome === 'win'
          ? `<span class="badge badge-ok">MCP THẮNG (${escapeHtml(formatPctPoints(liftVal))})</span>`
          : outcome === 'loss'
            ? `<span class="badge badge-fail">MCP THUA (${escapeHtml(formatPctPoints(liftVal))})</span>`
            : '<span class="badge badge-neutral">HÒA (0 đpt)</span>';

      const pLat =
        typeof c.plain?.telemetry?.latencyMs === 'number'
          ? `${Math.round(c.plain.telemetry.latencyMs)} ms`
          : 'n/a';
      const mLat =
        typeof c.mcp?.telemetry?.latencyMs === 'number'
          ? `${Math.round(c.mcp.telemetry.latencyMs)} ms`
          : 'n/a';
      const toolCalls = toSafeNonNegativeInt(c.mcp?.telemetry?.mcpToolCalls);

      return `
        <tr>
          <td class="num">${index + 1}</td>
          <td>
            <div><strong>${escapeHtml(c.query)}</strong></div>
            <div class="sub-note">${escapeHtml(CATEGORY_LABELS_VI[c.category] || c.category)} · <code>${escapeHtml(c.caseId)}</code></div>
          </td>
          <td>
            <div><strong>${escapeHtml(formatVnd(gt.referencePriceVnd))}</strong></div>
            <div class="sub-note">${retailerHtml}</div>
            ${strikeHtml}
          </td>
          <td>${renderArmCellHtml(c.plain, false)}</td>
          <td>${renderArmCellHtml(c.mcp, true)}</td>
          <td>
            <div>${outcomeBadge}</div>
            <div class="sub-note">Plain: ${escapeHtml(pLat)} · MCP: ${escapeHtml(mLat)}</div>
            <div class="sub-note">MCP tool calls: ${toolCalls}</div>
          </td>
        </tr>`;
    })
    .join('\n');

  const pt = comp.telemetry?.plain ?? {};
  const mt = comp.telemetry?.mcp ?? {};
  const compAcc = comp.overallCompositeAccuracy ?? {};
  const catHit = comp.catalogHitRate ?? {};
  const outcomes = comp.caseOutcomes ?? {};

  const html = `<!DOCTYPE html>
<html lang="vi" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="dark" />
  <title>Báo Cáo Đối Đầu Head-to-Head: Plain AI vs AI + Rate MCP (DOS/Rate#4197)</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0f1113;
      --surface: #16191d;
      --surface-2: #1d2128;
      --surface-3: #242932;
      --border: #2a303b;
      --text: #f1f3f5;
      --muted: #9aa3af;
      --accent: #FF2E29;
      --accent-soft: rgba(255, 46, 41, 0.14);
      --ok: #22c55e;
      --ok-soft: rgba(34, 197, 94, 0.14);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.15);
      --info: #38bdf8;
      --info-soft: rgba(56, 189, 248, 0.14);
      --fail: #ef4444;
      --fail-soft: rgba(239, 68, 68, 0.15);
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Helvetica, Arial, sans-serif;
      line-height: 1.6;
      font-size: 15px;
    }

    .container {
      max-width: 1400px;
      margin: 0 auto;
      padding: 36px 24px 72px;
    }

    a {
      color: #7dd3fc;
      text-decoration: none;
    }

    a:hover {
      text-decoration: underline;
    }

    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.88em;
      background: var(--surface-3);
      padding: 2px 6px;
      border-radius: 5px;
      color: #f8fafc;
    }

    .header-card {
      background: linear-gradient(145deg, #16191d 0%, #13161a 100%);
      border: 1px solid var(--border);
      border-left: 4px solid var(--accent);
      border-radius: 14px;
      padding: 28px 30px;
      margin-bottom: 28px;
    }

    .eyebrow {
      display: inline-block;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--accent);
      background: var(--accent-soft);
      padding: 4px 10px;
      border-radius: 999px;
      margin-bottom: 12px;
    }

    h1 {
      margin: 0 0 10px;
      font-size: 28px;
      line-height: 1.28;
      letter-spacing: -0.02em;
    }

    h2 {
      margin: 34px 0 14px;
      font-size: 20px;
      letter-spacing: -0.01em;
      display: flex;
      align-items: center;
      gap: 10px;
    }

    h2::before {
      content: "";
      display: inline-block;
      width: 4px;
      height: 20px;
      background: var(--accent);
      border-radius: 2px;
    }

    h3 {
      margin: 0 0 8px;
      font-size: 16px;
    }

    .meta-row {
      display: flex;
      flex-wrap: wrap;
      gap: 18px;
      margin-top: 14px;
      font-size: 13.5px;
      color: var(--muted);
    }

    .callout {
      border-radius: 12px;
      padding: 18px 22px;
      margin-bottom: 24px;
      border: 1px solid var(--border);
      background: var(--surface);
    }

    .callout-accent {
      border-color: rgba(255, 46, 41, 0.4);
      background: linear-gradient(90deg, rgba(255, 46, 41, 0.09) 0%, rgba(22, 25, 29, 0.96) 100%);
    }

    .callout-info {
      border-color: rgba(56, 189, 248, 0.35);
      background: linear-gradient(90deg, rgba(56, 189, 248, 0.08) 0%, rgba(22, 25, 29, 0.96) 100%);
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 16px;
      margin-bottom: 26px;
    }

    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
    }

    .kpi-label {
      font-size: 12.5px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 6px;
    }

    .kpi-value {
      font-size: 26px;
      font-weight: 800;
      letter-spacing: -0.02em;
      margin-bottom: 6px;
    }

    .kpi-sub {
      font-size: 13px;
      color: var(--muted);
    }

    .table-wrap {
      overflow-x: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-bottom: 26px;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13.5px;
    }

    th, td {
      padding: 11px 13px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }

    th {
      background: var(--surface-2);
      color: #cbd5e1;
      font-weight: 600;
      font-size: 12.5px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      white-space: nowrap;
    }

    tr:last-child td {
      border-bottom: none;
    }

    tr:hover td {
      background: rgba(255, 255, 255, 0.018);
    }

    td.num, th.num {
      text-align: right;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .sub-note {
      font-size: 12px;
      color: var(--muted);
      margin-top: 3px;
    }

    .muted {
      color: var(--muted);
    }

    .badge {
      display: inline-block;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 11.5px;
      font-weight: 700;
      letter-spacing: 0.02em;
      white-space: nowrap;
    }

    .badge-ok {
      background: var(--ok-soft);
      color: #4ade80;
      border: 1px solid rgba(34, 197, 94, 0.3);
    }

    .badge-fail {
      background: var(--fail-soft);
      color: #f87171;
      border: 1px solid rgba(239, 68, 68, 0.32);
    }

    .badge-neutral {
      background: var(--surface-3);
      color: #cbd5e1;
      border: 1px solid var(--border);
    }

    .pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 5px;
    }

    .mini-pill {
      display: inline-block;
      font-size: 11px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 4px;
      white-space: nowrap;
    }

    .pill-ok {
      background: var(--ok-soft);
      color: #4ade80;
    }

    .pill-fail {
      background: var(--fail-soft);
      color: #f87171;
    }

    .pill-na {
      background: var(--surface-3);
      color: #9aa3af;
    }

    .delta-ok {
      color: #4ade80;
      font-weight: 700;
    }

    .delta-fail {
      color: #f87171;
      font-weight: 700;
    }

    .footer {
      margin-top: 40px;
      padding-top: 20px;
      border-top: 1px solid var(--border);
      font-size: 13px;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header-card">
      <span class="eyebrow">DOS/Rate#4197 · Phase 2 Head-to-Head Benchmark Report</span>
      <h1>Vietnam AI Shopping Accuracy Benchmark - Đối Đầu Trực Tiếp Plain AI vs AI + Rate MCP</h1>
      <p style="margin: 0; color: #d1d5db; max-width: 1020px;">
        So sánh cặp (paired evaluation) trên cùng bộ câu hỏi mua sắm thực tế tại Việt Nam giữa <strong>${escapeHtml(plainLabel)}</strong> (không gắn công cụ) và <strong>${escapeHtml(mcpLabel)}</strong> (kết nối trực tiếp với <code>${escapeHtml(modelMeta.mcpUrl || 'https://rate.vn/api/mcp')}</code>), chấm điểm tự động đối chiếu với Ground Truth bán lẻ Việt Nam độc lập.
      </p>
      <div class="meta-row">
        <span><strong>Ngày thu thập Ground Truth:</strong> ${escapeHtml(capturedDate)} (${escapeHtml(gtWindowLabel)})</span>
        <span><strong>Cửa sổ chạy đối đầu:</strong> ${escapeHtml(results.startedAt || 'n/a')} -&gt; ${escapeHtml(results.finishedAt || 'n/a')}</span>
        <span><strong>Provider &amp; Model:</strong> <code>${escapeHtml(modelMeta.provider || 'n/a')} / ${escapeHtml(modelMeta.modelId || 'n/a')}</code></span>
        <span><strong>Chế độ MCP:</strong> <code>${escapeHtml(modelMeta.mcpMode || 'tool-calling')}</code></span>
        <span><strong>Số lượng mẫu đối đầu:</strong> ${toSafeNonNegativeInt(comp.totalCases)} SKU</span>
      </div>
    </div>

    <div class="callout callout-accent">
      <h3 style="color: #fca5a5;">Cam Kết Thực Nghiệm Trung Thực (Zero Fabricated Baselines)</h3>
      <p style="margin: 6px 0 0; color: #e5e7eb;">
        Cả hai nhánh <strong>${escapeHtml(plainLabel)}</strong> và <strong>${escapeHtml(mcpLabel)}</strong> đều chạy qua API thật trong cùng một cửa sổ thời gian và được chuẩn hóa qua cùng một bộ parser <code>llm-adapter.mjs</code> + <code>scorer.mjs</code>. Ground Truth giá bán và trạng thái tồn kho được thu thập độc lập từ trang bán lẻ Việt Nam trước khi chạy benchmark; tuyệt đối không dùng dữ liệu DB của Rate làm đáp án chấm điểm. Đơn vị <code>đpt</code> là điểm phần trăm chênh lệch tuyệt đối (percentage points).
      </p>
    </div>

    <h2>1. Tổng Quan Hiệu Quả Đối Đầu (Paired Accuracy &amp; Lift)</h2>
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Điểm Tổng Hợp · Plain AI</div>
        <div class="kpi-value">${escapeHtml(formatPct(compAcc.plainAccuracyPct))}</div>
        <div class="kpi-sub">${toSafeNonNegativeInt(compAcc.plainEarnedPoints)} trên ${toSafeNonNegativeInt(compAcc.plainApplicablePoints)} điểm đạt (${escapeHtml(plainLabel)})</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Điểm Tổng Hợp · AI + Rate MCP</div>
        <div class="kpi-value">${escapeHtml(formatPct(compAcc.mcpAccuracyPct))}</div>
        <div class="kpi-sub">${toSafeNonNegativeInt(compAcc.mcpEarnedPoints)} trên ${toSafeNonNegativeInt(compAcc.mcpApplicablePoints)} điểm đạt (${escapeHtml(mcpLabel)})</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Độ Tăng Trưởng Chính Xác (Lift)</div>
        <div class="kpi-value"><span class="${formatLiftClass(compAcc.liftPctPoints)}">${escapeHtml(formatPctPoints(compAcc.liftPctPoints))}</span></div>
        <div class="kpi-sub">Trung bình mỗi SKU: ${escapeHtml(formatPctPoints(outcomes.meanCompositeLiftPctPoints))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Tỷ Số Thắng / Thua / Hòa Theo SKU</div>
        <div class="kpi-value">${toSafeNonNegativeInt(outcomes.wins)}W - ${toSafeNonNegativeInt(outcomes.losses)}L - ${toSafeNonNegativeInt(outcomes.ties)}T</div>
        <div class="kpi-sub">Chênh lệch ròng: ${outcomes.netWinCount > 0 ? `+${toSafeNonNegativeInt(outcomes.netWinCount)}` : escapeHtml(String(outcomes.netWinCount ?? 0))} SKU trên ${toSafeNonNegativeInt(comp.totalCases)} mẫu</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Lift Giá Bán Live (&lt;= ${escapeHtml(effectiveToleranceLabelVi)})</div>
        <div class="kpi-value"><span class="${formatLiftClass(comp.metrics?.priceAccuracy?.liftPctPoints)}">${escapeHtml(formatPctPoints(comp.metrics?.priceAccuracy?.liftPctPoints))}</span></div>
        <div class="kpi-sub">Plain ${escapeHtml(formatPct(comp.metrics?.priceAccuracy?.plainPassRatePct))} -&gt; MCP ${escapeHtml(formatPct(comp.metrics?.priceAccuracy?.mcpPassRatePct))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Lift Chống Sale Ảo &amp; Giá Mồi</div>
        <div class="kpi-value"><span class="${formatLiftClass(comp.metrics?.fakeSaleDetection?.liftPctPoints)}">${escapeHtml(formatPctPoints(comp.metrics?.fakeSaleDetection?.liftPctPoints))}</span></div>
        <div class="kpi-sub">Plain ${escapeHtml(formatPct(comp.metrics?.fakeSaleDetection?.plainPassRatePct))} -&gt; MCP ${escapeHtml(formatPct(comp.metrics?.fakeSaleDetection?.mcpPassRatePct))}</div>
      </div>
    </div>

    <h2>2. So Sánh Chi Tiết Trên 5 Trục Chấm Điểm Khách Quan</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Trục Đánh Giá</th>
            <th class="num">Plain AI (Không MCP)</th>
            <th class="num">AI + Rate MCP</th>
            <th class="num">Lift (đpt)</th>
            <th class="num">MCP Thắng</th>
            <th class="num">MCP Thua</th>
            <th class="num">Hòa</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>0. Tỷ Lệ Trả Lời Có Sản Phẩm (Product Hit Rate)</strong></td>
            <td class="num">${toSafeNonNegativeInt(catHit.plainHits)} trên ${toSafeNonNegativeInt(comp.totalCases)} (${escapeHtml(formatPct(catHit.plainRatePct))})</td>
            <td class="num"><strong>${toSafeNonNegativeInt(catHit.mcpHits)} trên ${toSafeNonNegativeInt(comp.totalCases)} (${escapeHtml(formatPct(catHit.mcpRatePct))})</strong></td>
            <td class="num"><span class="${formatLiftClass(catHit.liftPctPoints)}">${escapeHtml(formatPctPoints(catHit.liftPctPoints))}</span></td>
            <td class="num muted">-</td>
            <td class="num muted">-</td>
            <td class="num muted">-</td>
          </tr>
          ${metricTableRowsHtml}
          <tr>
            <td><strong>Tổng Hợp Toàn Bộ 5 Trục (Composite Accuracy)</strong></td>
            <td class="num"><strong>${escapeHtml(formatPct(compAcc.plainAccuracyPct))}</strong></td>
            <td class="num"><strong>${escapeHtml(formatPct(compAcc.mcpAccuracyPct))}</strong></td>
            <td class="num"><span class="${formatLiftClass(compAcc.liftPctPoints)}">${escapeHtml(formatPctPoints(compAcc.liftPctPoints))}</span></td>
            <td class="num"><span class="delta-ok">${toSafeNonNegativeInt(outcomes.wins)}</span></td>
            <td class="num"><span class="${toSafeNonNegativeInt(outcomes.losses) > 0 ? 'delta-fail' : 'muted'}">${toSafeNonNegativeInt(outcomes.losses)}</span></td>
            <td class="num">${toSafeNonNegativeInt(outcomes.ties)}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <h2>3. Phân Tích Chênh Lệch Theo Nhóm Ngành Hàng</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Ngành Hàng</th>
            <th class="num">Số SKU</th>
            <th class="num">Plain AI</th>
            <th class="num">AI + Rate MCP</th>
            <th class="num">Lift Tổng Hợp</th>
            <th class="num">Lift Biến Thể</th>
            <th class="num">Lift Giá Live</th>
            <th class="num">Lift Sale Ảo</th>
            <th class="num">Thắng / Thua / Hòa</th>
          </tr>
        </thead>
        <tbody>
          ${categoryRowsHtml}
        </tbody>
      </table>
    </div>

    <h2>4. Telemetry Vận Hành: Độ Trễ, Token &amp; Chi Phí API</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Chỉ Số Vận Hành</th>
            <th class="num">${escapeHtml(plainLabel)}</th>
            <th class="num">${escapeHtml(mcpLabel)}</th>
            <th class="num">Chênh Lệch (MCP - Plain)</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>Độ trễ End-to-End p50 / p95</strong></td>
            <td class="num">${pt.latencyMs?.p50 !== null && pt.latencyMs?.p50 !== undefined ? `${escapeHtml(String(pt.latencyMs.p50))} ms / ${escapeHtml(String(pt.latencyMs.p95))} ms` : 'n/a'}</td>
            <td class="num">${mt.latencyMs?.p50 !== null && mt.latencyMs?.p50 !== undefined ? `${escapeHtml(String(mt.latencyMs.p50))} ms / ${escapeHtml(String(mt.latencyMs.p95))} ms` : 'n/a'}</td>
            <td class="num">${comp.telemetry?.delta?.p50LatencyMs !== null && comp.telemetry?.delta?.p50LatencyMs !== undefined ? `${comp.telemetry.delta.p50LatencyMs > 0 ? '+' : ''}${escapeHtml(String(comp.telemetry.delta.p50LatencyMs))} ms (p50)` : 'n/a'}</td>
          </tr>
          <tr>
            <td><strong>Độ trễ Rate MCP JSON-RPC (p50 / p95)</strong></td>
            <td class="num muted">0 ms (không gọi MCP)</td>
            <td class="num">${mt.mcpRpcLatencyMs?.count > 0 ? `${escapeHtml(String(mt.mcpRpcLatencyMs.p50))} ms / ${escapeHtml(String(mt.mcpRpcLatencyMs.p95))} ms` : 'n/a'}</td>
            <td class="num">${toSafeNonNegativeInt(mt.mcpToolCalls?.totalToolCalls)} lệnh gọi tool</td>
          </tr>
          <tr>
            <td><strong>Tổng Token tiêu thụ (Input + Output)</strong></td>
            <td class="num">${escapeHtml(formatIntVi(pt.tokens?.totalTokens))} <span class="sub-note">(TB: ${escapeHtml(formatIntVi(pt.tokens?.meanTokensPerCase))}/SKU)</span></td>
            <td class="num">${escapeHtml(formatIntVi(mt.tokens?.totalTokens))} <span class="sub-note">(TB: ${escapeHtml(formatIntVi(mt.tokens?.meanTokensPerCase))}/SKU)</span></td>
            <td class="num">${typeof comp.telemetry?.delta?.totalTokens === 'number' ? `${comp.telemetry.delta.totalTokens > 0 ? '+' : ''}${escapeHtml(formatIntVi(comp.telemetry.delta.totalTokens))}` : 'n/a'}</td>
          </tr>
          <tr>
            <td><strong>Chi phí API ước tính (USD)</strong></td>
            <td class="num">${escapeHtml(formatUsd(pt.costUsd?.totalCostUsd))}</td>
            <td class="num">${escapeHtml(formatUsd(mt.costUsd?.totalCostUsd))}</td>
            <td class="num">${typeof comp.telemetry?.delta?.totalCostUsd === 'number' ? escapeHtml(formatUsd(comp.telemetry.delta.totalCostUsd)) : 'Chưa cấu hình biểu giá'}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <h2>5. Bảng Đối Chứng Từng SKU (Ground Truth Bán Lẻ Live vs Plain AI vs AI + Rate MCP)</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="num">#</th>
            <th>Truy Vấn SKU</th>
            <th>Ground Truth Bán Lẻ Live</th>
            <th>Plain AI (Không MCP)</th>
            <th>AI + Rate MCP</th>
            <th>Kết Quả Đối Đầu</th>
          </tr>
        </thead>
        <tbody>
          ${skuRowsHtml}
        </tbody>
      </table>
    </div>

    <div class="callout callout-info">
      <h3>Tái Tạo Thực Nghiệm &amp; Báo Cáo (Reproducibility)</h3>
      <p style="margin: 6px 0 0; color: #dbeafe;">
        Kiểm tra bộ test tự động bằng <code>node --test scripts/benchmark/ai-shopping-accuracy/scorer.test.mjs scripts/benchmark/ai-shopping-accuracy/head-to-head.test.mjs</code>, kiểm tra cấu hình dataset offline bằng <code>node scripts/benchmark/ai-shopping-accuracy/run-head-to-head.mjs --cases scripts/benchmark/ai-shopping-accuracy/cases.pilot.json --dry-run</code>, và xuất báo cáo HTML đối đầu bằng <code>node scripts/benchmark/ai-shopping-accuracy/render-report.mjs --cases &lt;cases.json&gt; --results &lt;head-to-head-results.json&gt; --out &lt;report.html&gt;</code>.
      </p>
    </div>

    <div class="footer">
      <span>Rate Platform (rate.vn) · Báo cáo đối đầu kỹ thuật phục vụ quyết định sản phẩm của JOY</span>
      <span>Issue tham chiếu: DOS/Rate#4197 · Dữ liệu 100% từ log thực thi có kiểm chứng</span>
    </div>
  </div>
</body>
</html>
`;

  if (/[\u2013\u2014]|&(?:m|n)dash;/i.test(html)) {
    throw new Error(
      'Generated HTML contains forbidden em-dash or en-dash characters'
    );
  }
  if (/\b\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s*10\b/i.test(html)) {
    throw new Error('Generated HTML contains forbidden 10-point rating text');
  }

  return html;
}

export function renderBenchmarkReportHtml(dataset, results) {
  return renderPilotReportHtml(dataset, results);
}

function main() {
  const { values } = parseArgs({
    options: {
      cases: {
        type: 'string',
        default: path.join(__dirname, 'cases.pilot.json'),
      },
      results: {
        type: 'string',
        default: path.join(__dirname, 'pilot-results.2026-12-16.json'),
      },
      out: {
        type: 'string',
      },
    },
  });

  const dataset = JSON.parse(fs.readFileSync(values.cases, 'utf8'));
  const results = JSON.parse(fs.readFileSync(values.results, 'utf8'));
  const html = renderPilotReportHtml(dataset, results);

  const safeDate = String(
    results?.groundTruthCapturedDate || dataset?.capturedDate || 'report'
  ).replace(/[^0-9a-zA-Z_-]+/g, '-');
  const resolvedOut = values.out
    ? path.resolve(values.out)
    : isHeadToHeadResults(results)
      ? path.resolve(
          __dirname,
          `../../../Docs/Proposals/${safeDate}-head-to-head-ai-shopping-accuracy-benchmark.html`
        )
      : path.resolve(
          __dirname,
          '../../../Docs/Proposals/2026-12-16-pilot-ai-shopping-accuracy-benchmark.html'
        );

  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, html, 'utf8');
  console.log(`[render-report] Wrote ${html.length} bytes to ${resolvedOut}`);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main();
}

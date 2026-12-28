#!/usr/bin/env node
// Self-contained dark-theme Vietnamese HTML report generator for the live
// MCP/REST AI agent contract probe (DOS/Rate#5996).
//
// Enforces:
//   - `<meta name="color-scheme" content="dark">`
//   - `#0f1113` background and `#FF2E29` brand accent
//   - Full HTML escaping on every dynamic string and strict HTTPS href guard
//   - Zero Unicode em/en-dashes (U+2013/U+2014) or HTML dash entities
//   - Strictly 5-star terminology (zero 10-point ratio leakage in output)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const UNICODE_DASH_RE = /[\u2013\u2014]/g;
const HTML_DASH_ENTITY_RE = /&(?:m|n)dash;/gi;
const TEN_POINT_RATIO_RE = /(?<![\w/.,-])\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?(?![\w/])/g;
const BARE_SLASH_10_RE = /(?:^|\s)\/\s*10(?:\.0)?(?![\w/.,-])/g;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

function sanitizeDashes(raw) {
  return String(raw ?? '')
    .replace(UNICODE_DASH_RE, '-')
    .replace(HTML_DASH_ENTITY_RE, '-');
}

function scrubTenPointText(raw) {
  return sanitizeDashes(raw)
    .replace(TEN_POINT_RATIO_RE, '[redacted-non-5star-scale]')
    .replace(BARE_SLASH_10_RE, ' [redacted-non-5star-scale]');
}

function escapeHtml(raw) {
  return scrubTenPointText(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHttpsHref(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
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

function renderSafeUrl(rawUrl) {
  const safeHref = sanitizeHttpsHref(rawUrl);
  if (!safeHref) {
    return `<span class="mono">${escapeHtml(rawUrl ?? '-')}</span>`;
  }
  return `<a class="mono link" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(safeHref)}</a>`;
}

function renderBadge(ok, okLabel = 'ĐẠT', failLabel = 'CHƯA ĐẠT') {
  return ok
    ? `<span class="badge badge-ok">${escapeHtml(okLabel)}</span>`
    : `<span class="badge badge-fail">${escapeHtml(failLabel)}</span>`;
}

function formatMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '-';
  return `${(Math.round(ms * 100) / 100).toLocaleString('vi-VN')} ms`;
}

function formatPct(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '0%';
  return `${(Math.round(pct * 100) / 100).toLocaleString('vi-VN')}%`;
}

function formatTimestampVi(iso) {
  if (typeof iso !== 'string' || !iso.trim()) return '-';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return escapeHtml(iso);
  return escapeHtml(new Date(ms).toISOString());
}

/**
 * Renders a self-contained dark-theme Vietnamese HTML report from a probe JSON object.
 */
export function renderAgentContractReportHtml(report) {
  if (!report || typeof report !== 'object') {
    throw new Error('Report payload must be a valid object.');
  }

  const summary = report.summary ?? {};
  const thresholds = report.thresholds ?? {};
  const parity = report.parity ?? {};
  const categoryParity = report.categoryParity ?? {};
  const probes = Array.isArray(report.probes) ? report.probes : [];
  const violations = Array.isArray(report.violations) ? report.violations : [];
  const latency = summary.latencyMs ?? {};
  const isDryRun = report.mode === 'dry-run';
  const allPassed = Boolean(summary.allPassed);
  const probeById = new Map(probes.map((p) => [p.id, p]));

  const probeRowsHtml = probes
    .map((probe) => {
      const checks = Array.isArray(probe.checks) ? probe.checks : [];
      const passedCount = checks.filter((c) => c.pass).length;
      const freshness =
        probe.safeHeaders?.['x-rate-data-freshness'] ??
        probe.details?.freshness ??
        '-';
      const statusText =
        probe.httpStatus !== null && probe.httpStatus !== undefined
          ? String(probe.httpStatus)
          : 'LỖI';
      return `
        <tr>
          <td>
            <strong>${escapeHtml(probe.label ?? probe.id)}</strong>
            <div class="sub-note mono">${escapeHtml(probe.path ?? '-')}</div>
          </td>
          <td class="mono">${escapeHtml(probe.method ?? '-')}</td>
          <td class="num mono">${escapeHtml(statusText)}</td>
          <td class="num mono">${escapeHtml(formatMs(probe.latencyMs))}</td>
          <td class="mono small">${escapeHtml(freshness)}</td>
          <td class="num mono">${escapeHtml(`${passedCount}/${checks.length}`)}</td>
          <td>${renderBadge(Boolean(probe.pass))}</td>
        </tr>`;
    })
    .join('\n');

  const parityKeys = [
    ['genuineDeals', 'Deal giảm thật (genuineDeals)'],
    ['fakeSaleTraps', 'Cảnh báo giảm giá ảo (fakeSaleTraps)'],
    ['priceSpreadLeaders', 'Chênh lệch giá đa sàn (priceSpreadLeaders)'],
    ['categoryCounts', 'Thống kê danh mục (categoryCounts)'],
  ];

  const parityRowsHtml = parityKeys
    .map(([key, label]) => {
      const jsonVal = parity.jsonCounts?.[key];
      const mdVal = parity.markdownCounts?.[key];
      const match =
        Boolean(parity.evaluated) &&
        jsonVal !== undefined &&
        jsonVal === mdVal;
      return `
        <tr>
          <td>${escapeHtml(label)}</td>
          <td class="num mono">${escapeHtml(jsonVal ?? '-')}</td>
          <td class="num mono">${escapeHtml(mdVal ?? '-')}</td>
          <td>${parity.evaluated ? renderBadge(match, 'KHỚP', 'LỆCH') : '<span class="badge badge-neutral">CHƯA ĐÁNH GIÁ</span>'}</td>
        </tr>`;
    })
    .join('\n');

  const renderParityMetaRows = (targetParity) => `
    <tr>
      <td>URL chuẩn hóa trong phần đầu (canonicalUrl)</td>
      <td colspan="2">${targetParity.evaluated ? (targetParity.canonicalHeaderMatch ? 'Giống nhau' : 'Không khớp') : '-'}</td>
      <td>${targetParity.evaluated ? renderBadge(Boolean(targetParity.canonicalHeaderMatch), 'KHỚP', 'LỆCH') : '<span class="badge badge-neutral">CHƯA ĐÁNH GIÁ</span>'}</td>
    </tr>
    <tr>
      <td>Danh sách liên kết sản phẩm Markdown</td>
      <td colspan="2">${targetParity.evaluated ? (targetParity.linksMatch ? 'Giống nhau' : 'Không khớp') : '-'}</td>
      <td>${targetParity.evaluated ? renderBadge(Boolean(targetParity.linksMatch), 'KHỚP', 'LỆCH') : '<span class="badge badge-neutral">CHƯA ĐÁNH GIÁ</span>'}</td>
    </tr>
    <tr>
      <td>Header độ tươi dữ liệu (X-Rate-Data-Freshness)</td>
      <td colspan="2">${targetParity.evaluated ? (targetParity.freshnessMatch ? 'Giống nhau' : 'Không khớp') : '-'}</td>
      <td>${targetParity.evaluated ? renderBadge(Boolean(targetParity.freshnessMatch), 'KHỚP', 'LỆCH') : '<span class="badge badge-neutral">CHƯA ĐÁNH GIÁ</span>'}</td>
    </tr>`;

  const parityMetaRowsHtml = renderParityMetaRows(parity);
  const categoryParityMetaRowsHtml = renderParityMetaRows(categoryParity);

  const catJsonLeakCheck = probeById
    .get('ai_digest_category_json')
    ?.checks?.find((c) => c.id === 'no_cross_category_leakage');
  const catMdLeakCheck = probeById
    .get('ai_digest_category_markdown')
    ?.checks?.find((c) => c.id === 'no_cross_category_leakage');
  const categoryLeakageEvaluated = Boolean(catJsonLeakCheck && catMdLeakCheck);

  const categoryParityRowsHtml = parityKeys
    .map(([key, label]) => {
      const jsonVal = categoryParity.jsonCounts?.[key];
      const mdVal = categoryParity.markdownCounts?.[key];
      const match =
        Boolean(categoryParity.evaluated) &&
        jsonVal !== undefined &&
        jsonVal === mdVal;
      return `
        <tr>
          <td>${escapeHtml(label)}</td>
          <td class="num mono">${escapeHtml(jsonVal ?? '-')}</td>
          <td class="num mono">${escapeHtml(mdVal ?? '-')}</td>
          <td>${categoryParity.evaluated ? renderBadge(match, 'KHỚP', 'LỆCH') : '<span class="badge badge-neutral">CHƯA ĐÁNH GIÁ</span>'}</td>
        </tr>`;
    })
    .join('\n');

  const discoveryRowDefs = [
    ['mcp_tools_list', 'MCP tools/list', `${probeById.get('mcp_tools_list')?.details?.toolCount ?? '-'} / ${thresholds.expectedToolCount ?? 21}`],
    ['mcp_prompts_list', 'MCP prompts/list', `${probeById.get('mcp_prompts_list')?.details?.promptCount ?? '-'} / ${thresholds.expectedPromptCount ?? 5}`],
    ['mcp_prompts_get', 'MCP prompts/get (advise-buy-or-wait)', `${probeById.get('mcp_prompts_get')?.details?.messageCount ?? '-'} message`],
    ['mcp_resources_list', 'MCP resources/list', `${probeById.get('mcp_resources_list')?.details?.resourceCount ?? '-'} / ${thresholds.expectedResourceCount ?? 4}`],
    ['mcp_resource_read_digest_deals', 'MCP resources/read (rate://digest/deals)', `${probeById.get('mcp_resource_read_digest_deals')?.details?.linkCount ?? '-'} link`],
    ['mcp_resource_read_llms_txt', 'MCP resources/read (rate://llms.txt)', `${probeById.get('mcp_resource_read_llms_txt')?.details?.linkCount ?? '-'} link`],
    ['mcp_resource_templates_list', 'MCP resources/templates/list', `${probeById.get('mcp_resource_templates_list')?.details?.templateCount ?? '-'} (>= ${thresholds.minResourceTemplateCount ?? 7})`],
    ['well_known_agent_card', 'Discovery agent-card.json', `${probeById.get('well_known_agent_card')?.details?.skillCount ?? '-'} skills`],
    ['well_known_mcp_server_card', 'Discovery server-card.json (parity)', probeById.get('well_known_mcp_server_card')?.details?.parityEvaluated ? (probeById.get('well_known_mcp_server_card')?.details?.parityPassed ? 'KHỚP LIVE MCP' : 'LỆCH LIVE MCP') : '-'],
  ];

  const discoveryRowsHtml = discoveryRowDefs
    .map(([id, label, detail]) => {
      const p = probeById.get(id);
      return `
        <tr>
          <td><strong>${escapeHtml(label)}</strong></td>
          <td class="mono small">${escapeHtml(detail)}</td>
          <td class="num mono">${escapeHtml(p ? formatMs(p.latencyMs) : '-')}</td>
          <td>${p ? renderBadge(Boolean(p.pass)) : '<span class="badge badge-neutral">CHƯA CHẠY</span>'}</td>
        </tr>`;
    })
    .join('\n');

  const violationsSectionHtml =
    violations.length === 0
      ? `<div class="callout callout-ok">
          <strong>Không phát hiện vi phạm hợp đồng nào.</strong>
          Tất cả bề mặt MCP và REST đều đạt yêu cầu URL chuẩn hóa, thang 5 sao, gạch nối ASCII và đồng bộ JSON/Markdown.
        </div>`
      : `<div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Bề mặt</th>
                <th>Quy tắc</th>
                <th>Chi tiết lỗi</th>
                <th>Mẫu dữ liệu</th>
              </tr>
            </thead>
            <tbody>
              ${violations
                .map(
                  (v) => `
                <tr>
                  <td><strong>${escapeHtml(v.probeLabel ?? v.probeId)}</strong></td>
                  <td class="mono">${escapeHtml(v.rule)}</td>
                  <td>${escapeHtml(v.message)}</td>
                  <td class="mono small">${escapeHtml(v.sample ?? '-')}</td>
                </tr>`
                )
                .join('\n')}
            </tbody>
          </table>
        </div>`;

  const detailsAccordionHtml = probes
    .map((probe) => {
      const checks = Array.isArray(probe.checks) ? probe.checks : [];
      const headers = probe.safeHeaders && typeof probe.safeHeaders === 'object'
        ? Object.entries(probe.safeHeaders)
        : [];
      const headerChips =
        headers.length === 0
          ? '<span class="muted">Không có header được ghi nhận</span>'
          : headers
              .map(
                ([k, v]) =>
                  `<span class="chip mono">${escapeHtml(k)}: ${escapeHtml(v)}</span>`
              )
              .join(' ');
      const checkItems = checks
        .map(
          (c) => `
          <tr>
            <td class="mono small">${escapeHtml(c.id)}</td>
            <td>${renderBadge(Boolean(c.pass))}</td>
            <td>${escapeHtml(c.message)}</td>
            <td class="mono small">${escapeHtml(c.sample ?? '-')}</td>
          </tr>`
        )
        .join('\n');

      return `
        <details class="probe-detail"${probe.pass ? '' : ' open'}>
          <summary>
            <span class="summary-left">
              <strong>${escapeHtml(probe.label ?? probe.id)}</strong>
              <span class="mono muted">${escapeHtml(probe.method ?? '-')} ${escapeHtml(probe.path ?? '-')}</span>
            </span>
            <span>${renderBadge(Boolean(probe.pass))}</span>
          </summary>
          <div class="detail-body">
            <div class="header-strip">${headerChips}</div>
            <div class="table-wrap compact">
              <table>
                <thead>
                  <tr>
                    <th>Mã kiểm tra</th>
                    <th>Trạng thái</th>
                    <th>Nội dung</th>
                    <th>Mẫu</th>
                  </tr>
                </thead>
                <tbody>
                  ${checkItems}
                </tbody>
              </table>
            </div>
          </div>
        </details>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>Báo cáo kiểm tra hợp đồng AI Agent (MCP/REST) - Rate.vn</title>
  <style>
    :root {
      --bg: #0f1113;
      --surface: #16191d;
      --surface-2: #1c2026;
      --border: #2a3038;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #FF2E29;
      --ok: #22c55e;
      --ok-bg: rgba(34, 197, 94, 0.14);
      --fail: #ff5b57;
      --fail-bg: rgba(255, 46, 41, 0.16);
      --neutral-bg: rgba(148, 163, 184, 0.14);
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      padding: 28px 20px 48px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      line-height: 1.5;
    }

    .container {
      max-width: 1160px;
      margin: 0 auto;
    }

    .hero {
      border-bottom: 1px solid var(--border);
      padding-bottom: 20px;
      margin-bottom: 22px;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
    }

    .brand {
      font-size: 12px;
      font-weight: 800;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--accent);
      margin-bottom: 6px;
    }

    h1 {
      margin: 0 0 8px;
      font-size: 26px;
      line-height: 1.25;
      letter-spacing: -0.02em;
    }

    h2 {
      margin: 28px 0 12px;
      font-size: 18px;
      border-left: 3px solid var(--accent);
      padding-left: 10px;
    }

    .meta {
      color: var(--muted);
      font-size: 13.5px;
      display: flex;
      flex-wrap: wrap;
      gap: 8px 16px;
    }

    .hero-badges {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
    }

    .callout {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 15px 18px;
      margin-bottom: 22px;
      font-size: 14px;
    }

    .callout-accent {
      border-color: rgba(255, 46, 41, 0.42);
      background: linear-gradient(90deg, rgba(255, 46, 41, 0.09) 0%, rgba(22, 25, 29, 0.96) 100%);
    }

    .callout-ok {
      border-color: rgba(34, 197, 94, 0.4);
      background: linear-gradient(90deg, rgba(34, 197, 94, 0.1) 0%, rgba(22, 25, 29, 0.96) 100%);
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 14px;
      margin-bottom: 24px;
    }

    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px 18px;
    }

    .kpi-label {
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 6px;
    }

    .kpi-value {
      font-size: 25px;
      font-weight: 800;
      letter-spacing: -0.02em;
      margin-bottom: 4px;
    }

    .kpi-sub {
      font-size: 12.5px;
      color: var(--muted);
    }

    .table-wrap {
      overflow-x: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-bottom: 22px;
    }

    .table-wrap.compact {
      margin-bottom: 0;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13.5px;
    }

    th, td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }

    th {
      background: var(--surface-2);
      color: #cbd5e1;
      font-size: 11.5px;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      white-space: nowrap;
    }

    tr:last-child td { border-bottom: none; }

    td.num, th.num {
      text-align: right;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .sub-note {
      font-size: 12px;
      color: var(--muted);
      margin-top: 2px;
      word-break: break-all;
    }

    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    .small { font-size: 12px; }
    .muted { color: var(--muted); }

    .link {
      color: #93c5fd;
      text-decoration: none;
    }
    .link:hover { text-decoration: underline; }

    .badge {
      display: inline-block;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.03em;
      white-space: nowrap;
    }

    .badge-ok {
      color: #86efac;
      background: var(--ok-bg);
      border: 1px solid rgba(34, 197, 94, 0.4);
    }

    .badge-fail {
      color: #fca5a5;
      background: var(--fail-bg);
      border: 1px solid rgba(255, 46, 41, 0.45);
    }

    .badge-mode {
      color: #f8fafc;
      background: rgba(255, 46, 41, 0.18);
      border: 1px solid rgba(255, 46, 41, 0.5);
    }

    .badge-neutral {
      color: #cbd5e1;
      background: var(--neutral-bg);
      border: 1px solid var(--border);
    }

    .probe-detail {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-bottom: 12px;
      overflow: hidden;
    }

    .probe-detail summary {
      padding: 13px 16px;
      cursor: pointer;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      background: var(--surface-2);
      list-style: none;
    }

    .probe-detail summary::-webkit-details-marker { display: none; }

    .summary-left {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 12px;
      align-items: baseline;
    }

    .detail-body {
      padding: 14px;
    }

    .header-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 12px;
    }

    .chip {
      font-size: 11.5px;
      color: #cbd5e1;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 3px 8px;
      word-break: break-all;
    }

    footer {
      margin-top: 32px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      font-size: 12.5px;
      color: var(--muted);
    }

    @media (max-width: 640px) {
      body { padding: 18px 12px 36px; }
      h1 { font-size: 21px; }
      .kpi-value { font-size: 21px; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="hero">
      <div>
        <div class="brand">RATE.VN - WAVE 195 QA CONTRACT PROBE</div>
        <h1>Báo cáo kiểm tra hợp đồng AI Agent (MCP và REST)</h1>
        <div class="meta">
          <span>Nguồn: ${renderSafeUrl(report.baseUrl)}</span>
          <span>Thời điểm: ${formatTimestampVi(report.generatedAt)}</span>
          <span>Ngôn ngữ: ${escapeHtml(report.locale ?? '-')}</span>
          <span>Danh mục: ${escapeHtml(report.category ?? '-')}</span>
          <span>Danh mục lọc: ${escapeHtml(report.filteredCategory ?? 'smartphones')}</span>
          <span>Giới hạn: ${escapeHtml(report.limit ?? '-')}</span>
          <span>Slug kiểm thử: <strong class="mono">${escapeHtml(report.slug ?? '-')}</strong></span>
        </div>
      </div>
      <div class="hero-badges">
        <span class="badge badge-mode">${escapeHtml(isDryRun ? 'DRY-RUN OFFLINE' : 'LIVE PROBE')}</span>
        ${renderBadge(allPassed, 'TỔNG KẾT: ĐẠT', 'TỔNG KẾT: CHƯA ĐẠT')}
      </div>
    </header>

    <section class="callout callout-accent">
      <strong>Phạm vi bảo vệ:</strong>
      Kiểm tra chỉ đọc (zero write, không chạm database, không lộ bí mật), cưỡng chế HTTPS allowlist chống SSRF, chặn redirect ngoại vi,
      xác minh đủ <strong>${escapeHtml(thresholds.expectedToolCount ?? 21)}</strong> công cụ MCP, <strong>${escapeHtml(thresholds.expectedPromptCount ?? 5)}</strong> prompts (gồm <code class="mono">advise-buy-or-wait</code>),
      <strong>${escapeHtml(thresholds.expectedResourceCount ?? 4)}</strong> resources tĩnh (<code class="mono">rate://digest/deals</code>, <code class="mono">rate://llms.txt</code>),
      <strong>&gt;= ${escapeHtml(thresholds.minResourceTemplateCount ?? 7)}</strong> templates, đồng bộ <code class="mono">.well-known</code>,
      thang đánh giá 5 sao duy nhất, chỉ dùng gạch nối ASCII và chuẩn URL <code class="mono">https://rate.vn</code>.
    </section>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Kiểm tra đạt</div>
        <div class="kpi-value">${escapeHtml(`${summary.passedChecks ?? 0}/${summary.totalChecks ?? 0}`)}</div>
        <div class="kpi-sub">Tỷ lệ: ${escapeHtml(formatPct(summary.passRatePct))} - Bề mặt đạt: ${escapeHtml(`${summary.passedProbes ?? 0}/${summary.totalProbes ?? 0}`)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Độ trễ (p50 / p95 / max)</div>
        <div class="kpi-value">${escapeHtml(formatMs(latency.p95))}</div>
        <div class="kpi-sub">p50: ${escapeHtml(formatMs(latency.p50))} - max: ${escapeHtml(formatMs(latency.max))} - ngưỡng: ${escapeHtml(formatMs(thresholds.maxLatencyMs))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Đồng bộ JSON / Markdown</div>
        <div class="kpi-value">${renderBadge(Boolean(summary.parityPassed) && Boolean(summary.categoryParityPassed), 'KHỚP 100%', 'LỆCH')}</div>
        <div class="kpi-sub">Chính: ${summary.parityPassed ? 'Đạt' : 'Lỗi'} - Lọc danh mục: ${summary.categoryParityPassed ? 'Đạt' : 'Lỗi'} - Không rò danh mục: ${summary.noCrossCategoryLeakage ? 'Đạt' : 'Lỗi'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Sạch dữ liệu &amp; .well-known</div>
        <div class="kpi-value">${renderBadge(Boolean(summary.hygienePassed) && Boolean(summary.canonicalUrlsPassed) && Boolean(summary.serverCardParityPassed), 'SẠCH', 'CÓ LỖI')}</div>
        <div class="kpi-sub">URL chuẩn: ${summary.canonicalUrlsPassed ? 'Đạt' : 'Lỗi'} - Hygiene: ${summary.hygienePassed ? 'Đạt' : 'Lỗi'} - Server Card: ${summary.serverCardParityPassed ? 'Khớp' : 'Lệch'}</div>
      </div>
    </section>

    <h2>Tổng quan ${escapeHtml(probes.length)} bề mặt kiểm tra</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Bề mặt</th>
            <th>Method</th>
            <th class="num">HTTP</th>
            <th class="num">Độ trễ</th>
            <th>Freshness header</th>
            <th class="num">Kiểm tra</th>
            <th>Kết quả</th>
          </tr>
        </thead>
        <tbody>
          ${probeRowsHtml}
        </tbody>
      </table>
    </div>

    <h2>Đối chiếu đồng bộ AI Digest (JSON và Markdown)</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Hạng mục</th>
            <th class="num">JSON</th>
            <th class="num">Markdown</th>
            <th>Trạng thái</th>
          </tr>
        </thead>
        <tbody>
          ${parityRowsHtml}
          ${parityMetaRowsHtml}
        </tbody>
      </table>
    </div>

    <h2>Đối chiếu đồng bộ AI Digest lọc danh mục (${escapeHtml(report.filteredCategory ?? 'smartphones')})</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Hạng mục</th>
            <th class="num">JSON</th>
            <th class="num">Markdown</th>
            <th>Trạng thái</th>
          </tr>
        </thead>
        <tbody>
          ${categoryParityRowsHtml}
          ${categoryParityMetaRowsHtml}
          <tr>
            <td>Không rò rỉ dữ liệu khác danh mục (cross-category leakage)</td>
            <td colspan="2">${escapeHtml(report.filteredCategory ?? 'smartphones')}</td>
            <td>${categoryLeakageEvaluated ? renderBadge(Boolean(summary.noCrossCategoryLeakage), 'SẠCH', 'RÒ RỈ') : '<span class="badge badge-neutral">CHƯA ĐÁNH GIÁ</span>'}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <h2>Đối chiếu MCP Prompts, Resources, Templates và .well-known Parity</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Bề mặt</th>
            <th>Thông số kiểm tra</th>
            <th class="num">Độ trễ</th>
            <th>Kết quả</th>
          </tr>
        </thead>
        <tbody>
          ${discoveryRowsHtml}
        </tbody>
      </table>
    </div>

    <h2>Danh sách vi phạm</h2>
    ${violationsSectionHtml}

    <h2>Chi tiết từng kiểm tra và header an toàn</h2>
    ${detailsAccordionHtml}

    <footer>
      Báo cáo tự chứa nền tối (#0f1113, nhấn #FF2E29), không tải tài nguyên ngoài, thoát HTML đầy đủ và chỉ sử dụng thang 5 sao cùng gạch nối ASCII.
    </footer>
  </div>
</body>
</html>
`;

  // Final defense-in-depth guarantee: zero Unicode em/en-dashes or HTML dash entities.
  return sanitizeDashes(html);
}

async function main() {
  const { values } = parseArgs({
    options: {
      in: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });

  if (values.help || !values.in || !values.out) {
    console.log(
      'Usage: node render-agent-contract-report.mjs --in <probe-results.json> --out <report.html>'
    );
    if (!values.help) process.exitCode = 1;
    return;
  }

  const inPath = path.resolve(values.in);
  const outPath = path.resolve(values.out);
  const payload = JSON.parse(fs.readFileSync(inPath, 'utf8'));
  const html = renderAgentContractReportHtml(payload);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, 'utf8');
  console.log(`[contract-report] Wrote HTML report to ${outPath}`);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    console.error('[contract-report] Fatal error:', err.message);
    process.exitCode = 1;
  });
}

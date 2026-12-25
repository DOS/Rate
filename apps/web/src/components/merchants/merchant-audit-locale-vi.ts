/**
 * Lean `vi` translation subset for on-demand Merchant Markdown audit export.
 * Dynamically imported only when a visitor hovers/focuses or clicks Copy
 * Markdown so SSR HTML/RSC carries zero Markdown report payload (DOS/Rate#3741).
 * Exact key parity with `locales/vi.json` (`merchants.*`) is enforced by unit tests.
 */
export const merchantAuditMessages = {
  mdHeading: '### 🛡️ Tóm tắt độ tin cậy gian hàng: {name} ({platform})',
  mdCategoryLine: '- **Phân loại:** {type} | Shop ID: `{shopId}`',
  officialMallLabel: 'Gian hàng chính hãng (Official Mall)',
  standardShopLabel: 'Gian hàng tiêu chuẩn',
  mdTrustLineNoData:
    '- **Điểm tin cậy:** chưa có dữ liệu (chưa có điểm DOSafe lẫn đánh giá để phân tích)',
  mdTrustLine: '- **Điểm tin cậy:** **{score}/100** ({label})',
  mdDosafeLineNoData: '- **Rủi ro lừa đảo (DOSafe):** chưa có dữ liệu',
  mdDosafeLine: '- **Rủi ro lừa đảo (DOSafe):** {score}/100',
  mdPricingLine: '- **Rủi ro giá ảo (Rate):** {score}/100',
  mdPricingLineWithReason: '- **Rủi ro giá ảo (Rate):** {score}/100 ({reason})',
  mdPricingLineNoData: '- **Rủi ro giá ảo (Rate):** chưa có dữ liệu',
  mdSeedingLine: '- **Rủi ro đánh giá:** {score}/100',
  mdSeedingLineNoReviews:
    '- **Rủi ro đánh giá:** chưa đủ dữ liệu (chưa có đánh giá để phân tích)',
  riskReviewLabel: 'Rủi ro đánh giá',
  reviewRiskNoDataShort: 'Chưa đủ dữ liệu',
  mdRadarLine:
    '- **Tín hiệu giá:** 🟢 {genuine} tin bán dưới giá trung bình | 🚨 {traps} cảnh báo giá gốc bị nâng khống',
  mdAuthenticLine:
    '- **Tỷ lệ đánh giá thật:** {pct}% ({auth}/{total} đánh giá thật, đã lọc {flagged} đánh giá ảo/spam)',
  mdAuthenticLineNoReviews: '- **Tỷ lệ đánh giá thật:** chưa có đánh giá',
  mdProductsLine: '- **Số sản phẩm đang theo dõi giá:** {count} mẫu chuẩn hóa',
  mdUrlLine: '- **Hồ sơ trên Rate:** {url}',
} as const;

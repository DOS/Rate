export type DealsAiTriageLocale = 'vi' | 'en';

export type DealsAiTriageVerdictKey =
  'buy_now' | 'good_price' | 'wait_for_drop' | 'avoid_inflated';

export type DealsAiTriageConfidenceBandKey = 'high' | 'medium' | 'low';

export const DEALS_TRIAGE_MAX_ITEMS = 6;

export interface DealsAiTriageCopy {
  readonly locale: DealsAiTriageLocale;
  readonly regionLabel: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly subtitle: string;
  readonly shellHint: (count: number) => string;
  readonly launchCta: string;
  readonly launchCtaEmpty: string;
  readonly analyzeBtn: string;
  readonly reanalyzeBtn: string;
  readonly cancelBtn: string;
  readonly analyzingProgress: (done: number, total: number) => string;
  readonly progressAriaLabel: string;
  readonly noEligibleTitle: string;
  readonly noEligibleBody: string;
  readonly skippedNotice: (nonRetail: number, pct: number) => string;
  readonly cappedNotice: (shown: number, total: number) => string;
  readonly partialErrorNotice: (count: number) => string;
  readonly filterAllLabel: (count: number) => string;
  readonly filterGroupLabel: string;
  readonly summaryGroupLabel: string;
  readonly verdictLabels: Readonly<Record<DealsAiTriageVerdictKey, string>>;
  readonly verdictHints: Readonly<Record<DealsAiTriageVerdictKey, string>>;
  readonly confidenceBandLabels: Readonly<
    Record<DealsAiTriageConfidenceBandKey, string>
  >;
  readonly confidenceChipLabel: (pct: number, bandLabel: string) => string;
  readonly insufficientDataBadge: string;
  readonly insufficientDataHint: string;
  readonly cachedBadge: string;
  readonly currentPriceLabel: string;
  readonly marketLowPriceLabel: string;
  readonly radarOfferNote: (priceText: string) => string;
  readonly suggestedTargetLabel: string;
  readonly vsPriorFloorLabel: string;
  readonly deltaNoFloorLabel: string;
  readonly watchBtn: string;
  readonly watchingBadge: string;
  readonly watchFailedNotice: string;
  readonly watchCapacityFullNotice: (max: number) => string;
  readonly bulkWatchBtn: (count: number) => string;
  readonly bulkWatchDisabledBtn: string;
  readonly singleWatchDone: (name: string) => string;
  readonly bulkWatchDone: (count: number) => string;
  readonly bulkWatchPartialFailure: (saved: number, failed: number) => string;
  readonly bulkWatchCapacityPartial: (
    saved: number,
    skipped: number,
    max: number
  ) => string;
  readonly bulkWatchPartialMixed: (
    saved: number,
    failed: number,
    skipped: number,
    max: number
  ) => string;
  readonly viewItemLink: string;
  readonly errorItemBadge: string;
  readonly errorNetwork: string;
  readonly errorInvalidResponse: string;
  readonly errorRateLimited: string;
  readonly errorUnavailable: string;
  readonly errorNotFound: string;
  readonly retryBtn: string;
  readonly retryFailedBtn: (count: number) => string;
  readonly askClawBtn: string;
  readonly askClawIntro: string;
  readonly askClawSummary: (counts: {
    readonly buyNow: number;
    readonly goodPrice: number;
    readonly waitForDrop: number;
    readonly avoidInflated: number;
    readonly insufficientData: number;
  }) => string;
  readonly askClawPending: string;
  readonly askClawInsufficient: string;
  readonly askClawError: string;
  readonly askClawMore: (count: number) => string;
  readonly askClawQuestion: string;
  readonly emptyFilterText: string;
  readonly loadingChunkText: string;
  readonly chunkErrorText: string;
  readonly pendingLabel: string;
}

const VI_COPY: DealsAiTriageCopy = {
  locale: 'vi',
  regionLabel: 'Sàng lọc thời điểm deal bằng AI',
  eyebrow: 'AI THỜI ĐIỂM DEAL',
  title: 'Sàng lọc deal nên mua ngay bằng AI',
  subtitle:
    'Phân tích theo yêu cầu tối đa 6 deal bán lẻ VND hàng đầu bằng đáy 30 ngày EU Omnibus và chu kỳ 90 ngày, xếp hạng theo khuyến nghị và theo dõi giá chỉ 1 chạm.',
  shellHint: (count) =>
    count > 0
      ? `Sẵn sàng kiểm tra ${Math.min(count, DEALS_TRIAGE_MAX_ITEMS)} deal bán lẻ VND. Không tự gọi API khi mở trang.`
      : 'Hiện chưa có deal bán lẻ VND đủ điều kiện để phân tích.',
  launchCta: 'Phân tích deal hàng đầu bằng AI',
  launchCtaEmpty: 'Chưa có deal đủ điều kiện',
  analyzeBtn: 'Phân tích deal hàng đầu bằng AI',
  reanalyzeBtn: 'Quét lại',
  cancelBtn: 'Dừng quét',
  analyzingProgress: (done, total) => `Đang phân tích ${done}/${total}...`,
  progressAriaLabel: 'Tiến độ sàng lọc thời điểm deal bằng AI',
  noEligibleTitle: 'Chưa có deal bán lẻ VND đủ điều kiện',
  noEligibleBody:
    'Bộ sàng lọc AI hiện chỉ chấm điểm sản phẩm bán lẻ niêm yết bằng VND (tự bỏ qua tổ chức, địa điểm và mục tính theo %).',
  skippedNotice: (nonRetail, pct) => {
    const parts: string[] = [];
    if (nonRetail > 0) parts.push(`${nonRetail} mục phi bán lẻ`);
    if (pct > 0) parts.push(`${pct} mục tính theo %`);
    return `Đã bỏ qua: ${parts.join(', ')}.`;
  },
  cappedNotice: (shown, total) =>
    `Đang phân tích ${shown} deal hàng đầu trong ${total} deal đủ điều kiện.`,
  partialErrorNotice: (count) =>
    `${count} deal chưa lấy được tín hiệu thời điểm. Các kết quả còn lại vẫn hiển thị đầy đủ.`,
  filterAllLabel: (count) => `Tất cả (${count})`,
  filterGroupLabel: 'Lọc theo khuyến nghị AI',
  summaryGroupLabel: 'Tổng hợp khuyến nghị thời điểm deal',
  verdictLabels: {
    buy_now: 'Nên mua ngay',
    good_price: 'Giá tốt',
    wait_for_drop: 'Chờ giảm thêm',
    avoid_inflated: 'Tránh giá ảo',
  },
  verdictHints: {
    buy_now: 'Gần đáy lịch sử đã xác minh',
    good_price: 'Thấp hơn hoặc sát đáy 30 ngày',
    wait_for_drop: 'Chưa chạm vùng giá tối ưu',
    avoid_inflated: 'Dấu hiệu đẩy giá tham khảo',
  },
  confidenceBandLabels: {
    high: 'Cao',
    medium: 'Trung bình',
    low: 'Thấp',
  },
  confidenceChipLabel: (pct, bandLabel) => `Tin cậy ${pct}% - ${bandLabel}`,
  insufficientDataBadge: 'Chưa đủ dữ liệu',
  insufficientDataHint:
    'Chưa đủ lịch sử giá đã xác minh để xếp hạng thời điểm mua.',
  cachedBadge: 'Bộ nhớ đệm',
  currentPriceLabel: 'Giá hiện tại',
  marketLowPriceLabel: 'Giá thấp nhất (còn hàng)',
  radarOfferNote: (priceText) => `Giá offer radar: ${priceText}`,
  suggestedTargetLabel: 'Giá mục tiêu AI',
  vsPriorFloorLabel: 'so với đáy 30 ngày',
  deltaNoFloorLabel: 'Chưa có đáy 30 ngày đã xác minh',
  watchBtn: 'Theo dõi giá',
  watchingBadge: 'Đang theo dõi',
  watchFailedNotice:
    'Không thể lưu vào danh sách theo dõi (trình duyệt chặn lưu trữ hoặc bộ nhớ đầy).',
  watchCapacityFullNotice: (max) =>
    `Danh sách theo dõi đã đầy (${max}/${max}). Xóa bớt mục cũ trước khi thêm mới để giữ nguyên các cảnh báo đang có.`,
  bulkWatchBtn: (count) => `Tự theo dõi ${count} deal Nên mua ngay`,
  bulkWatchDisabledBtn: 'Không có deal Nên mua ngay mới',
  singleWatchDone: (name) =>
    `Đã xác nhận lưu "${name}" vào danh sách theo dõi.`,
  bulkWatchDone: (count) =>
    `Đã xác nhận lưu ${count} deal Nên mua ngay vào danh sách theo dõi.`,
  bulkWatchPartialFailure: (saved, failed) =>
    `Đã lưu ${saved} deal; ${failed} deal không thể ghi vào danh sách theo dõi.`,
  bulkWatchCapacityPartial: (saved, skipped, max) =>
    `Đã lưu ${saved} deal; bỏ qua ${skipped} deal vì danh sách theo dõi đã đạt giới hạn ${max} mục (giữ nguyên các cảnh báo đang có).`,
  bulkWatchPartialMixed: (saved, failed, skipped, max) =>
    `Đã lưu ${saved} deal; ${failed} deal lỗi lưu trữ và bỏ qua ${skipped} deal do đạt giới hạn ${max} mục (giữ nguyên các cảnh báo đang có).`,
  viewItemLink: 'Xem sản phẩm',
  errorItemBadge: 'Lỗi kiểm tra',
  errorNetwork: 'Không thể kết nối máy chủ. Vui lòng thử lại.',
  errorInvalidResponse: 'Dữ liệu phản hồi không hợp lệ.',
  errorRateLimited: 'Quá giới hạn yêu cầu. Vui lòng chờ vài giây rồi thử lại.',
  errorUnavailable: 'Dịch vụ phân tích tạm thời gián đoạn.',
  errorNotFound: 'Không tìm thấy sản phẩm trên hệ thống.',
  retryBtn: 'Thử lại',
  retryFailedBtn: (count) => `Thử lại mục lỗi (${count})`,
  askClawBtn: 'Hỏi DOS Claw về các deal này',
  askClawIntro:
    'Hãy giúp tôi so sánh và ưu tiên các deal bán lẻ VND này từ bộ sàng lọc AI của Rate:',
  askClawSummary: (counts) => {
    const base = `Tóm tắt khuyến nghị: Nên mua ngay ${counts.buyNow}, Giá tốt ${counts.goodPrice}, Chờ giảm thêm ${counts.waitForDrop}, Tránh giá ảo ${counts.avoidInflated}`;
    return counts.insufficientData > 0
      ? `${base} (chưa đủ dữ liệu: ${counts.insufficientData}).`
      : `${base}.`;
  },
  askClawPending: 'chưa phân tích',
  askClawInsufficient: 'chưa đủ dữ liệu',
  askClawError: 'lỗi kiểm tra',
  askClawMore: (count) => `...và ${count} deal khác.`,
  askClawQuestion:
    'Deal nào đáng mua nhất ngay lúc này, deal nào nên chờ giảm giá thêm, và có rủi ro nào cần lưu ý?',
  emptyFilterText: 'Không có deal nào khớp nhóm khuyến nghị này.',
  loadingChunkText: 'Đang tải bộ sàng lọc deal bằng AI...',
  chunkErrorText:
    'Không thể tải bộ sàng lọc AI lúc này. Danh sách deal bên dưới vẫn hoạt động bình thường.',
  pendingLabel: 'Đang chờ lượt kiểm tra...',
};

const EN_COPY: DealsAiTriageCopy = {
  locale: 'en',
  regionLabel: 'AI Deal Timing Triage',
  eyebrow: 'AI DEAL TIMING',
  title: 'Triage genuine deals with AI',
  subtitle:
    'On-demand timing check for up to the top 6 visible retail VND deals using EU Omnibus 30-day floors and 90-day cycles, ranked by verdict with 1-click auto-watch.',
  shellHint: (count) =>
    count > 0
      ? `Ready to check ${Math.min(count, DEALS_TRIAGE_MAX_ITEMS)} eligible retail VND deal${Math.min(count, DEALS_TRIAGE_MAX_ITEMS) === 1 ? '' : 's'}. Zero API calls on page load.`
      : 'No eligible retail VND deals available in the current filter.',
  launchCta: 'Analyze top deals with AI',
  launchCtaEmpty: 'No eligible deals',
  analyzeBtn: 'Analyze top deals with AI',
  reanalyzeBtn: 'Re-analyze',
  cancelBtn: 'Stop scan',
  analyzingProgress: (done, total) => `Analyzing ${done}/${total}...`,
  progressAriaLabel: 'AI deal timing triage progress',
  noEligibleTitle: 'No eligible retail VND deals to analyze',
  noEligibleBody:
    'AI Deal Timing Triage currently scores VND retail products only (organizations, places, and %-denominated items are skipped).',
  skippedNotice: (nonRetail, pct) => {
    const parts: string[] = [];
    if (nonRetail > 0) parts.push(`${nonRetail} non-retail`);
    if (pct > 0) parts.push(`${pct} %-denominated`);
    return `Skipped: ${parts.join(', ')}.`;
  },
  cappedNotice: (shown, total) =>
    `Evaluating top ${shown} of ${total} eligible visible deals.`,
  partialErrorNotice: (count) =>
    `${count} deal(s) failed to load. Remaining results are shown below.`,
  filterAllLabel: (count) => `All (${count})`,
  filterGroupLabel: 'Filter by AI verdict',
  summaryGroupLabel: 'AI deal timing verdict summary',
  verdictLabels: {
    buy_now: 'Buy now',
    good_price: 'Good price',
    wait_for_drop: 'Wait for drop',
    avoid_inflated: 'Avoid inflated',
  },
  verdictHints: {
    buy_now: 'Near verified historical floor',
    good_price: 'Below or close to 30d floor',
    wait_for_drop: 'Above optimal entry zone',
    avoid_inflated: 'Inflated reference price risk',
  },
  confidenceBandLabels: {
    high: 'High',
    medium: 'Medium',
    low: 'Low',
  },
  confidenceChipLabel: (pct, bandLabel) => `${pct}% confidence - ${bandLabel}`,
  insufficientDataBadge: 'Insufficient data',
  insufficientDataHint:
    'Not enough verified price history to score buy timing yet.',
  cachedBadge: 'Cached',
  currentPriceLabel: 'Current low',
  marketLowPriceLabel: 'Market low (in stock)',
  radarOfferNote: (priceText) => `Radar offer: ${priceText}`,
  suggestedTargetLabel: 'AI target price',
  vsPriorFloorLabel: 'vs 30d floor',
  deltaNoFloorLabel: 'No verified 30d floor yet',
  watchBtn: 'Auto-watch',
  watchingBadge: 'Watching',
  watchFailedNotice:
    'Unable to save to watchlist (storage is unavailable or full).',
  watchCapacityFullNotice: (max) =>
    `Watchlist is full (${max}/${max}). Remove an older item before adding new ones so existing alerts are preserved.`,
  bulkWatchBtn: (count) => `Auto-watch ${count} Buy Now`,
  bulkWatchDisabledBtn: 'No new Buy Now deals',
  singleWatchDone: (name) => `Confirmed "${name}" saved to your watchlist.`,
  bulkWatchDone: (count) =>
    `Confirmed ${count} Buy Now deal${count === 1 ? '' : 's'} saved to your watchlist.`,
  bulkWatchPartialFailure: (saved, failed) =>
    `Saved ${saved} deal(s); ${failed} could not be persisted to your watchlist.`,
  bulkWatchCapacityPartial: (saved, skipped, max) =>
    `Saved ${saved} deal(s); skipped ${skipped} because your watchlist reached its ${max}-item limit (existing alerts preserved).`,
  bulkWatchPartialMixed: (saved, failed, skipped, max) =>
    `Saved ${saved} deal(s); ${failed} failed to save and ${skipped} skipped at the ${max}-item limit (existing alerts preserved).`,
  viewItemLink: 'View product',
  errorItemBadge: 'Check failed',
  errorNetwork: 'Could not reach the server. Please try again.',
  errorInvalidResponse: 'Invalid response received from timing advisor.',
  errorRateLimited: 'Rate limit reached. Wait a moment and retry.',
  errorUnavailable: 'Timing advisor is temporarily unavailable.',
  errorNotFound: 'Product was not found.',
  retryBtn: 'Retry',
  retryFailedBtn: (count) => `Retry failed (${count})`,
  askClawBtn: 'Ask DOS Claw about these deals',
  askClawIntro:
    'Help me compare and prioritize these VND retail deals from Rate AI Deal Timing Triage:',
  askClawSummary: (counts) => {
    const base = `Verdict summary: Buy now ${counts.buyNow}, Good price ${counts.goodPrice}, Wait for drop ${counts.waitForDrop}, Avoid inflated ${counts.avoidInflated}`;
    return counts.insufficientData > 0
      ? `${base} (insufficient data: ${counts.insufficientData}).`
      : `${base}.`;
  },
  askClawPending: 'not analyzed yet',
  askClawInsufficient: 'insufficient data',
  askClawError: 'check failed',
  askClawMore: (count) => `...and ${count} more deal(s).`,
  askClawQuestion:
    'Which deal is the strongest buy right now, which should I wait on, and what risks should I check?',
  emptyFilterText: 'No analyzed deals matched this verdict filter.',
  loadingChunkText: 'Loading AI Deal Timing Triage...',
  chunkErrorText:
    'Unable to load AI Deal Timing Triage right now. The deals list below remains fully usable.',
  pendingLabel: 'Queued for analysis...',
};

export function resolveDealsAiTriageLocale(
  locale?: string | null
): DealsAiTriageLocale {
  if (
    typeof locale === 'string' &&
    locale.trim().toLowerCase().startsWith('en')
  ) {
    return 'en';
  }
  return 'vi';
}

export function resolveDealsAiTriageCopy(
  locale?: string | null
): DealsAiTriageCopy {
  return resolveDealsAiTriageLocale(locale) === 'en' ? EN_COPY : VI_COPY;
}

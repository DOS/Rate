export type WatchlistAiAdvisorLocale = 'vi' | 'en';

export type WatchlistAiAdvisorVerdictKey =
  'buy_now' | 'good_price' | 'wait_for_drop' | 'avoid_inflated';

export type WatchlistAiAdvisorConfidenceBandKey = 'high' | 'medium' | 'low';

export interface WatchlistAiAdvisorCopy {
  readonly locale: WatchlistAiAdvisorLocale;
  readonly regionLabel: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly subtitle: string;
  readonly collapsedCta: (eligibleCount: number) => string;
  readonly collapsedHint: string;
  readonly analyzeBtn: string;
  readonly reanalyzeBtn: string;
  readonly cancelBtn: string;
  readonly analyzingProgress: (done: number, total: number) => string;
  readonly progressAriaLabel: string;
  readonly noEligibleTitle: string;
  readonly noEligibleBody: string;
  readonly skippedNotice: (nonRetail: number, pct: number) => string;
  readonly partialErrorNotice: (count: number) => string;
  readonly filterAllLabel: (count: number) => string;
  readonly filterGroupLabel: string;
  readonly summaryGroupLabel: string;
  readonly verdictLabels: Readonly<
    Record<WatchlistAiAdvisorVerdictKey, string>
  >;
  readonly verdictHints: Readonly<Record<WatchlistAiAdvisorVerdictKey, string>>;
  readonly confidenceBandLabels: Readonly<
    Record<WatchlistAiAdvisorConfidenceBandKey, string>
  >;
  readonly confidenceChipLabel: (pct: number, bandLabel: string) => string;
  readonly insufficientDataBadge: string;
  readonly insufficientDataHintNoInStock: string;
  readonly insufficientDataHintShortWindow: (
    spanDays: number,
    obsCount: number
  ) => string;
  readonly insufficientDataHintNoPercentile: string;
  readonly insufficientDataHintGeneric: string;
  readonly currentPriceLabel: string;
  readonly suggestedTargetLabel: string;
  readonly savedTargetLabel: string;
  readonly vsPriorFloorLabel: string;
  readonly deltaNoFloorLabel: string;
  readonly targetSyncedChip: string;
  readonly targetAlreadyLowerChip: string;
  readonly bulkSyncBtn: (count: number) => string;
  readonly bulkSyncDisabledBtn: string;
  readonly bulkSyncDone: (count: number) => string;
  readonly bulkSyncSavingCloud: (count: number) => string;
  readonly bulkSyncLocalOnly: (count: number) => string;
  readonly bulkSyncCloudDone: (count: number) => string;
  readonly bulkSyncCloudPartial: (
    syncedCount: number,
    totalCount: number
  ) => string;
  readonly bulkSyncStoragePartial: (
    syncedCount: number,
    failedCount: number
  ) => string;
  readonly bulkSyncStorageFailed: (failedCount: number) => string;
  readonly bulkSyncSkippedSuffix: (skippedCount: number) => string;
  readonly askClawPrioritizeBtn: string;
  readonly askClawPrioritizeIntro: string;
  readonly askClawPrioritizePending: string;
  readonly askClawPrioritizeInsufficient: string;
  readonly askClawPrioritizeMore: (count: number) => string;
  readonly askClawPrioritizeQuestion: string;
  readonly comboOptimizerCta: (count: number) => string;
  readonly comboSubsetNote: (selected: number, total: number) => string;
  readonly viewItemLink: string;
  readonly errorItemBadge: string;
  readonly errorNetwork: string;
  readonly errorInvalidResponse: string;
  readonly errorRateLimited: string;
  readonly errorUnavailable: string;
  readonly errorNotFound: string;
  readonly retryBtn: string;
  readonly retryFailedBtn: (count: number) => string;
  readonly emptyBucketText: string;
  readonly cachedBadge: string;
  readonly loadingChunkText: string;
  readonly chunkErrorText: string;
  readonly pendingLabel: string;
}

const VI_COPY: WatchlistAiAdvisorCopy = {
  locale: 'vi',
  regionLabel: 'Cố vấn thời điểm mua AI cho danh sách theo dõi',
  eyebrow: 'CỐ VẤN THỜI ĐIỂM AI',
  title: 'Nên mua ngay hay chờ giảm thêm?',
  subtitle:
    'Một chạm để Rate quét từng sản phẩm bán lẻ qua chuẩn EU Omnibus 30 ngày và chu kỳ 90 ngày, gợi ý giá mục tiêu thông minh và gom combo tối ưu.',
  collapsedCta: (count) =>
    count > 0 ? `Phân tích AI (${count} sản phẩm)` : 'Mở cố vấn thời điểm AI',
  collapsedHint:
    'Chỉ tải mô-đun khi bạn bấm phân tích. Tự bỏ qua tổ chức, địa điểm và sản phẩm tính theo %.',
  analyzeBtn: 'Phân tích danh sách',
  reanalyzeBtn: 'Quét lại',
  cancelBtn: 'Dừng quét',
  analyzingProgress: (done, total) => `Đang phân tích ${done}/${total}...`,
  progressAriaLabel: 'Tiến độ phân tích thời điểm mua AI',
  noEligibleTitle: 'Chưa có sản phẩm bán lẻ đủ điều kiện phân tích',
  noEligibleBody:
    'Cố vấn thời điểm AI hiện chỉ hỗ trợ sản phẩm bán lẻ niêm yết bằng VND (bỏ qua tổ chức, địa điểm và lãi suất %).',
  skippedNotice: (nonRetail, pct) => {
    const parts: string[] = [];
    if (nonRetail > 0) parts.push(`${nonRetail} mục phi bán lẻ`);
    if (pct > 0) parts.push(`${pct} mục tính theo %`);
    return `Đã bỏ qua: ${parts.join(', ')}.`;
  },
  partialErrorNotice: (count) =>
    `${count} sản phẩm chưa lấy được tín hiệu. Các kết quả khác vẫn hiển thị đầy đủ.`,
  filterAllLabel: (count) => `Tất cả (${count})`,
  filterGroupLabel: 'Lọc theo khuyến nghị AI',
  summaryGroupLabel: 'Tổng hợp khuyến nghị mua sắm',
  verdictLabels: {
    buy_now: 'Nên mua ngay',
    good_price: 'Giá tốt',
    wait_for_drop: 'Chờ giảm thêm',
    avoid_inflated: 'Tránh giá ảo',
  },
  verdictHints: {
    buy_now: 'Gần đáy 30/90 ngày',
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
  insufficientDataHintNoInStock:
    'Chưa có giá còn hàng bằng VND để xác minh thời điểm mua.',
  insufficientDataHintShortWindow: (spanDays, obsCount) =>
    `Chưa đủ lịch sử giá (${spanDays} ngày / ${obsCount} mẫu; cần tối thiểu 30 ngày).`,
  insufficientDataHintNoPercentile:
    'Chưa đủ dữ liệu để tính phân vị giá 90 ngày.',
  insufficientDataHintGeneric:
    'Chưa đủ bằng chứng giá để đưa ra khuyến nghị mua sắm.',
  currentPriceLabel: 'Giá hiện tại',
  suggestedTargetLabel: 'Mục tiêu AI',
  savedTargetLabel: 'Mục tiêu đang đặt',
  vsPriorFloorLabel: 'so với đáy 30 ngày',
  deltaNoFloorLabel: 'Chưa có đáy 30 ngày đã xác minh',
  targetSyncedChip: 'Đã đồng bộ mục tiêu',
  targetAlreadyLowerChip: 'Đã đặt bằng gợi ý',
  bulkSyncBtn: (count) => `Áp dụng tất cả mục tiêu gợi ý (${count})`,
  bulkSyncDisabledBtn: 'Không có mục tiêu mới để áp dụng',
  bulkSyncDone: (count) =>
    `Đã cập nhật giá mục tiêu AI cho ${count} sản phẩm trong danh sách theo dõi.`,
  bulkSyncSavingCloud: (count) =>
    `Đã lưu cục bộ ${count} giá mục tiêu AI. Đang đồng bộ cảnh báo email...`,
  bulkSyncLocalOnly: (count) =>
    `Đã lưu cục bộ ${count} giá mục tiêu AI. Đăng nhập để đồng bộ cảnh báo email.`,
  bulkSyncCloudDone: (count) =>
    `Đã lưu cục bộ và đồng bộ cảnh báo email cho ${count} sản phẩm.`,
  bulkSyncCloudPartial: (syncedCount, totalCount) =>
    `Đã lưu cục bộ ${totalCount} sản phẩm, nhưng đồng bộ cảnh báo email thành công ${syncedCount}/${totalCount}.`,
  bulkSyncStoragePartial: (syncedCount, failedCount) =>
    `Đã lưu ${syncedCount} mục tiêu AI, nhưng ${failedCount} mục không thể ghi vào bộ nhớ trình duyệt.`,
  bulkSyncStorageFailed: (failedCount) =>
    `Không thể ghi ${failedCount} mục tiêu AI vào bộ nhớ trình duyệt. Vui lòng kiểm tra dung lượng lưu trữ.`,
  bulkSyncSkippedSuffix: (skippedCount) => ` (đã bỏ qua ${skippedCount} mục)`,
  askClawPrioritizeBtn: 'Hỏi DOS Claw ưu tiên danh sách',
  askClawPrioritizeIntro:
    'Hãy giúp tôi sắp xếp thứ tự ưu tiên mua cho danh sách theo dõi Rate này dựa trên tín hiệu giá hiện có:',
  askClawPrioritizePending: 'chưa phân tích',
  askClawPrioritizeInsufficient: 'chưa đủ dữ liệu',
  askClawPrioritizeMore: (count) => `...và ${count} sản phẩm khác.`,
  askClawPrioritizeQuestion:
    'Nên mua món nào trước, món nào nên chờ giảm giá thêm, và món nào cần theo dõi kỹ?',
  comboOptimizerCta: (count) => `Tối ưu combo (${count} sản phẩm)`,
  comboSubsetNote: (selected, total) =>
    `Tối ưu combo lấy ${selected}/${total} sản phẩm đủ điều kiện đầu tiên.`,
  viewItemLink: 'Xem sản phẩm',
  errorItemBadge: 'Lỗi kiểm tra',
  errorNetwork: 'Không thể kết nối máy chủ. Vui lòng thử lại.',
  errorInvalidResponse: 'Dữ liệu phản hồi không hợp lệ.',
  errorRateLimited: 'Quá giới hạn yêu cầu. Vui lòng chờ vài giây rồi thử lại.',
  errorUnavailable: 'Dịch vụ phân tích tạm thời gián đoạn.',
  errorNotFound: 'Không tìm thấy sản phẩm trên hệ thống.',
  retryBtn: 'Thử lại',
  retryFailedBtn: (count) => `Thử lại mục lỗi (${count})`,
  emptyBucketText: 'Không có sản phẩm nào trong nhóm khuyến nghị này.',
  cachedBadge: 'Bộ nhớ đệm',
  loadingChunkText: 'Đang tải cố vấn thời điểm AI...',
  chunkErrorText:
    'Không thể tải mô-đun cố vấn AI lúc này. Danh sách theo dõi vẫn hoạt động bình thường.',
  pendingLabel: 'Đang chờ lượt kiểm tra...',
};

const EN_COPY: WatchlistAiAdvisorCopy = {
  locale: 'en',
  regionLabel: 'AI Watchlist Timing Advisor',
  eyebrow: 'AI TIMING ADVISOR',
  title: 'Buy now or wait for a drop?',
  subtitle:
    'One click checks each watched retail item against EU Omnibus 30-day floors and 90-day cycles, syncs smart targets, and launches the combo cart optimizer.',
  collapsedCta: (count) =>
    count > 0 ? `Analyze with AI (${count})` : 'Open AI Timing Advisor',
  collapsedHint:
    'Loads on demand when you click. Automatically skips organizations, places, and %-denominated entries.',
  analyzeBtn: 'Analyze watchlist',
  reanalyzeBtn: 'Re-analyze',
  cancelBtn: 'Stop scan',
  analyzingProgress: (done, total) => `Analyzing ${done}/${total}...`,
  progressAriaLabel: 'AI timing analysis progress',
  noEligibleTitle: 'No eligible retail items to analyze',
  noEligibleBody:
    'The AI Timing Advisor currently scores VND retail products only (organizations, places, and % rate items are skipped).',
  skippedNotice: (nonRetail, pct) => {
    const parts: string[] = [];
    if (nonRetail > 0) parts.push(`${nonRetail} non-retail`);
    if (pct > 0) parts.push(`${pct} %-denominated`);
    return `Skipped: ${parts.join(', ')}.`;
  },
  partialErrorNotice: (count) =>
    `${count} item(s) failed to load. Remaining recommendations are shown below.`,
  filterAllLabel: (count) => `All (${count})`,
  filterGroupLabel: 'Filter by AI verdict',
  summaryGroupLabel: 'AI verdict summary',
  verdictLabels: {
    buy_now: 'Buy now',
    good_price: 'Good price',
    wait_for_drop: 'Wait for drop',
    avoid_inflated: 'Avoid inflated',
  },
  verdictHints: {
    buy_now: 'Near 30/90-day floor',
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
  insufficientDataHintNoInStock:
    'No verified in-stock VND price is currently available.',
  insufficientDataHintShortWindow: (spanDays, obsCount) =>
    `Price history is still building (${spanDays}d / ${obsCount} sample${obsCount === 1 ? '' : 's'}; 30d minimum).`,
  insufficientDataHintNoPercentile:
    'Not enough price history yet to compute a 90-day percentile.',
  insufficientDataHintGeneric:
    'Not enough verified price evidence to issue an actionable verdict.',
  currentPriceLabel: 'Current low',
  suggestedTargetLabel: 'AI target',
  savedTargetLabel: 'Current target',
  vsPriorFloorLabel: 'vs 30d floor',
  deltaNoFloorLabel: 'No verified 30d floor yet',
  targetSyncedChip: 'Target synced',
  targetAlreadyLowerChip: 'Already matched',
  bulkSyncBtn: (count) => `Apply all suggested targets (${count})`,
  bulkSyncDisabledBtn: 'No new suggested targets to apply',
  bulkSyncDone: (count) =>
    `Updated smart target price for ${count} watched item${count === 1 ? '' : 's'}.`,
  bulkSyncSavingCloud: (count) =>
    `Saved ${count} smart target${count === 1 ? '' : 's'} locally. Syncing cloud alerts...`,
  bulkSyncLocalOnly: (count) =>
    `Saved ${count} smart target${count === 1 ? '' : 's'} locally. Sign in to sync cloud alerts.`,
  bulkSyncCloudDone: (count) =>
    `Saved locally and synced cloud alerts for ${count} watched item${count === 1 ? '' : 's'}.`,
  bulkSyncCloudPartial: (syncedCount, totalCount) =>
    `Saved ${totalCount} item${totalCount === 1 ? '' : 's'} locally, but cloud alert sync succeeded for ${syncedCount}/${totalCount}.`,
  bulkSyncStoragePartial: (syncedCount, failedCount) =>
    `Saved ${syncedCount} smart target${syncedCount === 1 ? '' : 's'}, but ${failedCount} could not be persisted to browser storage.`,
  bulkSyncStorageFailed: (failedCount) =>
    `Could not persist ${failedCount} smart target${failedCount === 1 ? '' : 's'} to browser storage. Check storage availability.`,
  bulkSyncSkippedSuffix: (skippedCount) => ` (skipped ${skippedCount})`,
  askClawPrioritizeBtn: 'Ask DOS Claw to prioritize my watchlist',
  askClawPrioritizeIntro:
    'Help me prioritize what to buy first from my Rate watchlist based on these current timing signals:',
  askClawPrioritizePending: 'not analyzed yet',
  askClawPrioritizeInsufficient: 'insufficient data',
  askClawPrioritizeMore: (count) => `...and ${count} more item(s).`,
  askClawPrioritizeQuestion:
    'Which should I buy first, which should I wait on, and what target drops should I watch closely?',
  comboOptimizerCta: (count) => `Optimize combo (${count} items)`,
  comboSubsetNote: (selected, total) =>
    `Combo optimizer includes the first ${selected} of ${total} eligible items.`,
  viewItemLink: 'View product',
  errorItemBadge: 'Check failed',
  errorNetwork: 'Could not reach the server. Please try again.',
  errorInvalidResponse: 'Invalid response received from advisor.',
  errorRateLimited: 'Rate limit reached. Wait a moment and retry.',
  errorUnavailable: 'Timing advisor is temporarily unavailable.',
  errorNotFound: 'Product was not found.',
  retryBtn: 'Retry',
  retryFailedBtn: (count) => `Retry failed (${count})`,
  emptyBucketText: 'No watched items matched this verdict bucket.',
  cachedBadge: 'Cached',
  loadingChunkText: 'Loading AI Timing Advisor...',
  chunkErrorText:
    'Unable to load the AI Timing Advisor right now. Your watchlist remains fully usable.',
  pendingLabel: 'Queued for analysis...',
};

export function resolveWatchlistAiAdvisorLocale(
  locale?: string | null
): WatchlistAiAdvisorLocale {
  if (
    typeof locale === 'string' &&
    locale.trim().toLowerCase().startsWith('en')
  ) {
    return 'en';
  }
  return 'vi';
}

export function resolveWatchlistAiAdvisorCopy(
  locale?: string | null
): WatchlistAiAdvisorCopy {
  return resolveWatchlistAiAdvisorLocale(locale) === 'en' ? EN_COPY : VI_COPY;
}

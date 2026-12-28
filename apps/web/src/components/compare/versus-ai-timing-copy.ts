export type VersusAiTimingLocale = 'vi' | 'en';

export type VersusAiTimingVerdictKey =
  'buy_now' | 'good_price' | 'wait_for_drop' | 'avoid_inflated';

export type VersusAiTimingConfidenceBand = 'high' | 'medium' | 'low';

export interface VersusAiTimingCopy {
  readonly eyebrow: string;
  readonly heading: string;
  readonly subtitle: string;
  readonly loadingAria: string;
  readonly verdicts: Readonly<Record<VersusAiTimingVerdictKey, string>>;
  readonly confidenceLabel: string;
  readonly confidenceAria: string;
  readonly confidenceBands: Readonly<
    Record<VersusAiTimingConfidenceBand, string>
  >;
  readonly insufficientDataBadge: string;
  readonly insufficientDataNote: string;
  readonly insufficientDataNoInStock: string;
  readonly insufficientDataWindowTruncated: string;
  readonly insufficientDataBlackoutGap: string;
  readonly insufficientDataObservedDays: string;
  readonly omnibusCertifiedBadge: string;
  readonly observedDaysLabel: string;
  readonly percentile90dLabel: string;
  readonly targetPriceLabel: string;
  readonly targetPriceUnavailable: string;
  readonly winnerHeading: string;
  readonly winnerTieBadge: string;
  readonly winnerBuyNow: string;
  readonly winnerBetterTiming: string;
  readonly winnerSameVerdictPercentile: string;
  readonly winnerSameVerdictConfidence: string;
  readonly winnerTie: string;
  readonly winnerBothWait: string;
  readonly winnerBothAvoid: string;
  readonly winnerSingleReady: string;
  readonly winnerSingleCaution: string;
  readonly winnerInsufficient: string;
  readonly winnerLoadError: string;
  readonly winnerPartialError: string;
  readonly itemSkippedNonRetail: string;
  readonly itemSkippedPct: string;
  readonly itemNotFound: string;
  readonly itemError: string;
  readonly bothSkippedNonRetail: string;
  readonly bothSkippedPct: string;
  readonly bothSkippedMixed: string;
  readonly autoWatchBtn: string;
  readonly autoWatchUpdateBtn: string;
  readonly autoWatchSavedBtn: string;
  readonly autoWatchConfirmed: string;
  readonly autoWatchSaveError: string;
  readonly watchlistLink: string;
  readonly retryBtn: string;
  readonly chunkErrorMessage: string;
}

const VI_COPY: VersusAiTimingCopy = {
  eyebrow: 'Tư vấn AI',
  heading: 'Nên mua mẫu nào lúc này?',
  subtitle:
    'So sánh song song đáy giá 30 ngày chuẩn EU Omnibus, chu kỳ 90 ngày và gợi ý đặt cảnh báo giá từ Rate.',
  loadingAria: 'Đang tải tư vấn thời điểm mua AI cho cặp so sánh',
  verdicts: {
    buy_now: 'Mua ngay',
    good_price: 'Giá tốt',
    wait_for_drop: 'Chờ giảm thêm',
    avoid_inflated: 'Tránh giá ảo',
  },
  confidenceLabel: 'Độ tin cậy',
  confidenceAria: 'Độ tin cậy tư vấn AI cho {name}: {pct}, mức {band}',
  confidenceBands: {
    high: 'Cao',
    medium: 'Trung bình',
    low: 'Thấp',
  },
  insufficientDataBadge: 'Đang tích lũy',
  insufficientDataNote:
    'Chưa đủ tín hiệu xác minh chuẩn EU Omnibus để chứng nhận thời điểm mua. Chỉ mang tính tham khảo sớm.',
  insufficientDataNoInStock:
    'Hiện chưa có nơi bán còn hàng đã xác minh để đánh giá thời điểm mua. Chỉ mang tính tham khảo sớm.',
  insufficientDataWindowTruncated:
    'Cửa sổ lịch sử giá chạm giới hạn phân trang nên tạm ẩn đáy giá chứng nhận và khuyến nghị mua ngay.',
  insufficientDataBlackoutGap:
    'Lịch sử giá có khoảng trống dữ liệu trong cửa sổ 30 ngày chuẩn EU Omnibus nên chưa thể chứng nhận đáy giá.',
  insufficientDataObservedDays:
    'Mới ghi nhận {days} ngày lịch sử giá xác minh (cần tối thiểu 30 ngày để chứng nhận EU Omnibus). Chỉ mang tính tham khảo sớm.',
  omnibusCertifiedBadge: 'Chuẩn Omnibus 30d',
  observedDaysLabel: '{days} ngày theo dõi',
  percentile90dLabel: 'Chu kỳ 90d: P{pct}',
  targetPriceLabel: 'Giá mục tiêu gợi ý',
  targetPriceUnavailable: 'Chưa đủ lịch sử giá xác minh để gợi ý mục tiêu.',
  winnerHeading: 'Khuyến nghị thời điểm mua',
  winnerTieBadge: 'Ngang nhau',
  winnerBuyNow:
    '{winner} đang ở vùng giá nên mua ngay ({verdict}), lợi thế thời điểm rõ rệt hơn {loser}.',
  winnerBetterTiming:
    '{winner} có thời điểm mua tốt hơn lúc này ({winnerVerdict}) so với {loser} ({loserVerdict}).',
  winnerSameVerdictPercentile:
    'Cả hai cùng mức {verdict}, nhưng {winner} sát đáy 90 ngày hơn (P{winnerPct} so với P{loserPct}).',
  winnerSameVerdictConfidence:
    'Cả hai cùng mức {verdict}, nhưng {winner} có độ tin cậy dữ liệu cao hơn ({winnerConf} so với {loserConf}).',
  winnerTie:
    'Hai mẫu có thời điểm mua tương đương ({verdict}). Hãy ưu tiên theo nhu cầu và giá bán thấp nhất.',
  winnerBothWait:
    'Cả hai đều đang ở trạng thái chờ giảm thêm. Nên bật theo dõi giá mục tiêu trước khi chốt đơn.',
  winnerBothAvoid:
    'Cả hai đều có dấu hiệu giá tham khảo bị đẩy cao. Nên chờ đợt điều chỉnh giá đã xác minh.',
  winnerSingleReady:
    'Chỉ {winner} có đủ dữ liệu xác minh và đang ở mức {verdict}. Mẫu còn lại chưa đủ cơ sở so sánh thời điểm.',
  winnerSingleCaution:
    'Chỉ {winner} có đủ dữ liệu xác minh nhưng hiện khuyến nghị {verdict}. Nên cân nhắc chờ thêm.',
  winnerInsufficient:
    'Chưa đủ dữ liệu lịch sử giá xác minh 30 ngày để chọn bên có thời điểm mua tốt hơn.',
  winnerLoadError:
    'Chưa thể tải tư vấn thời điểm mua cho cả hai mẫu lúc này. Vui lòng thử lại.',
  winnerPartialError:
    'Chưa thể tải tư vấn thời điểm mua cho {failed} nên tạm ẩn khuyến nghị so sánh. Vui lòng thử lại.',
  itemSkippedNonRetail:
    'Mục phi bán lẻ (địa điểm hoặc tổ chức) không áp dụng tư vấn thời điểm giá bán lẻ.',
  itemSkippedPct:
    'Sản phẩm niêm yết theo % (lãi suất) không áp dụng tư vấn giá mục tiêu VND.',
  itemNotFound: 'Chưa có dữ liệu tư vấn thời điểm mua cho mẫu này.',
  itemError: 'Chưa thể tải tư vấn thời điểm mua cho mẫu này.',
  bothSkippedNonRetail:
    'Cặp so sánh này là địa điểm hoặc tổ chức phi bán lẻ nên không áp dụng tư vấn Mua hay Chờ.',
  bothSkippedPct:
    'Cặp so sánh này niêm yết theo tỷ lệ % nên không áp dụng tư vấn giá mục tiêu VND.',
  bothSkippedMixed:
    'Không có mẫu bán lẻ niêm yết VND nào trong cặp này để chạy tư vấn thời điểm mua AI.',
  autoWatchBtn: 'Theo dõi {price}',
  autoWatchUpdateBtn: 'Cập nhật {price}',
  autoWatchSavedBtn: 'Đang theo dõi {price}',
  autoWatchConfirmed: 'Đã lưu cảnh báo {name} ở mức {price}.',
  autoWatchSaveError:
    'Không thể lưu vào danh sách theo dõi trên trình duyệt này. Vui lòng thử lại.',
  watchlistLink: 'Xem danh sách theo dõi',
  retryBtn: 'Thử lại',
  chunkErrorMessage: 'Chưa thể tải mô-đun tư vấn thời điểm mua AI lúc này.',
};

const EN_COPY: VersusAiTimingCopy = {
  eyebrow: 'AI advisor',
  heading: 'Which one has better buy timing?',
  subtitle:
    'Side-by-side 30-day EU Omnibus prior price floor, 90-day cycle context, and target-price tracking from Rate.',
  loadingAria: 'Loading AI buy timing comparison',
  verdicts: {
    buy_now: 'Buy now',
    good_price: 'Good price',
    wait_for_drop: 'Wait for drop',
    avoid_inflated: 'Avoid inflated',
  },
  confidenceLabel: 'Confidence',
  confidenceAria: 'AI timing confidence for {name}: {pct}, {band}',
  confidenceBands: {
    high: 'High',
    medium: 'Medium',
    low: 'Low',
  },
  insufficientDataBadge: 'Early data',
  insufficientDataNote:
    'Not enough verified EU Omnibus signals are available yet to certify buy timing. Treat as early guidance.',
  insufficientDataNoInStock:
    'No verified in-stock listing is currently available to score buy timing. Treat as early guidance.',
  insufficientDataWindowTruncated:
    'History window reached the pagination cap, so certified price lows and buy-now recommendations are withheld.',
  insufficientDataBlackoutGap:
    'Price history contains a tracking gap inside the 30-day EU Omnibus window, so certification is withheld.',
  insufficientDataObservedDays:
    'Only {days} day(s) of verified price history recorded (minimum 30 days required for EU Omnibus certification). Treat as early guidance.',
  omnibusCertifiedBadge: 'Omnibus 30d',
  observedDaysLabel: '{days} tracked days',
  percentile90dLabel: '90d cycle: P{pct}',
  targetPriceLabel: 'Suggested target price',
  targetPriceUnavailable:
    'Not enough verified price history yet to suggest a target.',
  winnerHeading: 'Timing recommendation',
  winnerTieBadge: 'Timing tie',
  winnerBuyNow:
    '{winner} is in buy-now territory ({verdict}), offering stronger timing than {loser}.',
  winnerBetterTiming:
    '{winner} has better buy timing right now ({winnerVerdict}) than {loser} ({loserVerdict}).',
  winnerSameVerdictPercentile:
    'Both rate {verdict}, but {winner} sits lower in its 90-day cycle (P{winnerPct} vs P{loserPct}).',
  winnerSameVerdictConfidence:
    'Both rate {verdict}, but {winner} carries higher data confidence ({winnerConf} vs {loserConf}).',
  winnerTie:
    'Both models show similar buy timing ({verdict}). Decide by feature fit and verified lowest price.',
  winnerBothWait:
    'Both models advise waiting for a drop. Set a target price alert before buying.',
  winnerBothAvoid:
    'Both models show inflated reference pricing. Wait for a verified drop.',
  winnerSingleReady:
    'Only {winner} has certified history right now ({verdict}). The other item lacks enough data for a head-to-head timing pick.',
  winnerSingleCaution:
    'Only {winner} has certified history and it currently advises {verdict}. Consider waiting.',
  winnerInsufficient:
    'Neither item has enough certified 30-day price history yet to pick a timing winner.',
  winnerLoadError:
    'Unable to load buy-timing advice for both models right now. Please try again.',
  winnerPartialError:
    'Unable to load buy-timing advice for {failed}, so the timing comparison is withheld. Please try again.',
  itemSkippedNonRetail:
    'Non-retail entity (place or organization); retail buy-timing advice is skipped.',
  itemSkippedPct:
    'Percentage-quoted item (rate/yield); VND target-price advice is skipped.',
  itemNotFound: 'No buy-timing advice is available for this model yet.',
  itemError: 'Unable to load buy-timing advice for this model right now.',
  bothSkippedNonRetail:
    'Both items are non-retail places or organizations, so Buy-or-Wait advice is skipped.',
  bothSkippedPct:
    'Both items are quoted in percentages, so VND target-price advice is skipped.',
  bothSkippedMixed:
    'Neither item in this matchup is a VND retail listing eligible for AI timing advice.',
  autoWatchBtn: 'Watch at {price}',
  autoWatchUpdateBtn: 'Update to {price}',
  autoWatchSavedBtn: 'Watching {price}',
  autoWatchConfirmed: 'Saved price alert for {name} at {price}.',
  autoWatchSaveError:
    'Could not save to your watchlist in this browser. Please try again.',
  watchlistLink: 'Open watchlist',
  retryBtn: 'Try again',
  chunkErrorMessage:
    'Unable to load the AI timing comparison module right now.',
};

export function resolveVersusAiTimingLocale(
  locale: unknown
): VersusAiTimingLocale {
  if (typeof locale !== 'string') return 'vi';
  const normalized = locale.trim().toLowerCase();
  return normalized === 'en' || normalized.startsWith('en-') ? 'en' : 'vi';
}

export function getVersusAiTimingCopy(locale: unknown): VersusAiTimingCopy {
  return resolveVersusAiTimingLocale(locale) === 'en' ? EN_COPY : VI_COPY;
}

export function formatVersusAiTimingTemplate(
  template: string,
  vars: Record<string, string | number>
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : match
  );
}

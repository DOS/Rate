export type BuyOrWaitCopyLocale = 'vi' | 'en';

export type BuyOrWaitCopyVerdict =
  'buy_now' | 'good_price' | 'wait_for_drop' | 'avoid_inflated';

export type BuyOrWaitCopyConfidenceBand = 'high' | 'medium' | 'low';

export interface BuyOrWaitCopy {
  readonly eyebrow: string;
  readonly heading: string;
  readonly subtitle: string;
  readonly loadingAria: string;
  readonly verdicts: Record<BuyOrWaitCopyVerdict, string>;
  readonly insufficientDataBadge: string;
  readonly insufficientDataNotice: string;
  readonly omnibusCertifiedBadge: string;
  readonly observedDaysLabel: string;
  readonly inStockCountLabel: string;
  readonly percentile90dLabel: string;
  readonly confidenceLabel: string;
  readonly confidenceAria: string;
  readonly confidenceBands: Record<BuyOrWaitCopyConfidenceBand, string>;
  readonly reasonsHeading: string;
  readonly noReasonsFallback: string;
  readonly targetPriceHeading: string;
  readonly targetPriceUnavailable: string;
  readonly autoWatchBtn: string;
  readonly autoWatchUpdateBtn: string;
  readonly autoWatchSavedBtn: string;
  readonly autoWatchConfirmed: string;
  readonly autoWatchSaveError: string;
  readonly watchlistLink: string;
  readonly errorMessage: string;
  readonly notFoundMessage: string;
  readonly retryBtn: string;
}

const VI_COPY: BuyOrWaitCopy = {
  eyebrow: 'Tư vấn AI',
  heading: 'Nên mua ngay hay chờ?',
  subtitle:
    'Phân tích từ đáy giá 30 ngày chuẩn EU Omnibus, chu kỳ 90 ngày và độ tin cậy nguồn bán.',
  loadingAria: 'Đang tải tư vấn Mua hay Chờ',
  verdicts: {
    buy_now: 'Mua ngay',
    good_price: 'Giá tốt',
    wait_for_drop: 'Chờ giảm thêm',
    avoid_inflated: 'Tránh nâng giá ảo',
  },
  insufficientDataBadge: 'Dữ liệu đang tích lũy',
  insufficientDataNotice:
    'Chưa đủ 30 ngày lịch sử giá xác minh chuẩn EU Omnibus. Nhận định dưới đây chỉ mang tính tham khảo sớm.',
  omnibusCertifiedBadge: 'Chuẩn EU Omnibus 30 ngày',
  observedDaysLabel: '{days} ngày lịch sử giá',
  inStockCountLabel: '{count} nơi bán còn hàng',
  percentile90dLabel: 'Chu kỳ 90 ngày: P{pct}',
  confidenceLabel: 'Độ tin cậy',
  confidenceAria: 'Độ tin cậy tư vấn Mua hay Chờ: {pct}, mức {band}',
  confidenceBands: {
    high: 'Cao',
    medium: 'Trung bình',
    low: 'Thấp',
  },
  reasonsHeading: 'Lý do chính',
  noReasonsFallback:
    'Hệ thống đang tiếp tục thu thập thêm dữ liệu giá và đánh giá đã xác minh.',
  targetPriceHeading: 'Giá mục tiêu gợi ý',
  targetPriceUnavailable:
    'Chưa đủ lịch sử giá xác minh để đề xuất giá mục tiêu cụ thể.',
  autoWatchBtn: 'Theo dõi ở mức {price}',
  autoWatchUpdateBtn: 'Cập nhật mục tiêu {price}',
  autoWatchSavedBtn: 'Đã bật theo dõi {price}',
  autoWatchConfirmed:
    'Đã lưu cảnh báo giá mục tiêu {price} vào danh sách theo dõi.',
  autoWatchSaveError:
    'Không thể lưu vào danh sách theo dõi trên trình duyệt này. Vui lòng thử lại.',
  watchlistLink: 'Xem danh sách theo dõi',
  errorMessage: 'Chưa thể tải tư vấn Mua hay Chờ lúc này.',
  notFoundMessage: 'Sản phẩm này chưa có dữ liệu tư vấn thời điểm mua.',
  retryBtn: 'Thử lại',
};

const EN_COPY: BuyOrWaitCopy = {
  eyebrow: 'AI advisor',
  heading: 'Buy now or wait?',
  subtitle:
    'Grounded in the 30-day EU Omnibus prior price floor, 90-day cycle percentile, and verified seller depth.',
  loadingAria: 'Loading Buy-or-Wait advice',
  verdicts: {
    buy_now: 'Buy now',
    good_price: 'Good price',
    wait_for_drop: 'Wait for drop',
    avoid_inflated: 'Avoid inflated',
  },
  insufficientDataBadge: 'Early data',
  insufficientDataNotice:
    'Fewer than 30 days of verified EU Omnibus price history are available yet. Treat this timing signal as early guidance.',
  omnibusCertifiedBadge: 'EU Omnibus 30d certified',
  observedDaysLabel: '{days} tracked days',
  inStockCountLabel: '{count} in-stock offers',
  percentile90dLabel: '90d cycle: P{pct}',
  confidenceLabel: 'Confidence',
  confidenceAria: 'Buy-or-Wait advice confidence: {pct}, {band}',
  confidenceBands: {
    high: 'High',
    medium: 'Medium',
    low: 'Low',
  },
  reasonsHeading: 'Key reasons',
  noReasonsFallback:
    'Verified price history and review trust signals are still accumulating.',
  targetPriceHeading: 'Suggested target price',
  targetPriceUnavailable:
    'Not enough certified price history yet to suggest a specific target price.',
  autoWatchBtn: 'Watch at {price}',
  autoWatchUpdateBtn: 'Update target to {price}',
  autoWatchSavedBtn: 'Watching at {price}',
  autoWatchConfirmed: 'Saved target price alert at {price} to your watchlist.',
  autoWatchSaveError:
    'Could not save to your watchlist in this browser. Please try again.',
  watchlistLink: 'Open watchlist',
  errorMessage: 'Unable to load Buy-or-Wait advice right now.',
  notFoundMessage:
    'No Buy-or-Wait timing data is available for this product yet.',
  retryBtn: 'Try again',
};

export function resolveBuyOrWaitLocale(locale: unknown): BuyOrWaitCopyLocale {
  if (typeof locale !== 'string') return 'vi';
  const normalized = locale.trim().toLowerCase();
  return normalized === 'en' || normalized.startsWith('en-') ? 'en' : 'vi';
}

export function getBuyOrWaitCopy(locale: unknown): BuyOrWaitCopy {
  return resolveBuyOrWaitLocale(locale) === 'en' ? EN_COPY : VI_COPY;
}

export function formatBuyOrWaitTemplate(
  template: string,
  vars: Record<string, string | number>
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : match
  );
}

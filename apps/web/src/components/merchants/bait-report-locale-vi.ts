/**
 * Lean static copy of `locales/vi.json#baitReport` so Turbopack emits a ~2 KB
 * lazy chunk instead of bundling the full 200+ KB `vi.json` when the bait
 * price report modal is opened on `/merchants/[id]` (DOS/Rate#3741).
 *
 * Parity with `apps/web/locales/vi.json` is enforced by
 * `apps/web/src/components/merchants/__tests__/merchant-cwv-payload.test.ts`.
 */
export const baitReport = {
  baitReportButton: 'Báo giá ảo / hết hàng',
  baitReportCompactButton: 'Báo giá ảo',
  baitReportModalTitle: 'Báo cáo shop treo giá ảo SEO / hết hàng',
  baitReportSelectReason: 'Chọn tình trạng bạn gặp phải:',
  baitReportReasonOos: 'Web ghi còn hàng nhưng nhắn/gọi tới báo hết hàng',
  baitReportReasonHigherPrice:
    'Web treo giá thấp nhưng nhắn tới báo giá cao hơn thực tế',
  baitReportReasonSwitchModel:
    'Treo giá mẫu hot rồi dụ đổi sang mẫu khác / máy cũ / hàng lock',
  baitReportQuotedPriceLabel: 'Giá thực tế shop báo (VND, tùy chọn):',
  baitReportQuotedPricePlaceholder: 'Ví dụ: 18500000',
  baitReportNoteLabel:
    'Ghi chú ngắn cho bộ phận kiểm duyệt (tùy chọn, không hiện công khai):',
  baitReportNotePlaceholder:
    'Ví dụ: nhắn tin hỏi mua bản 256GB thì báo hết hàng...',
  baitReportAntiAbuseHint:
    'Bảo vệ chống tố ảo: chỉ tài khoản đã xác thực hoạt động từ 7 ngày mới gửi được báo cáo; mỗi người chỉ tính 1 phiếu cho mỗi shop; cảnh báo công khai chỉ hiện khi có từ 3 người mua độc lập báo cáo trong 90 ngày.',
  baitReportAlreadyActive:
    'Bạn đã gửi báo cáo cho mục này. Bạn có thể cập nhật lý do hoặc rút lại báo cáo bên dưới.',
  baitReportSubmit: 'Gửi báo cáo',
  baitReportSubmitting: 'Đang gửi...',
  baitReportRetractButton: 'Rút lại báo cáo',
  baitReportClose: 'Đóng',
  baitReportSubmittedSuccess:
    'Đã ghi nhận báo cáo của bạn. Cảnh báo công khai hiển thị khi có từ 3 người mua độc lập báo cáo trong 90 ngày.',
  baitReportRetractedSuccess: 'Đã rút lại báo cáo của bạn.',
  baitReportAuthRequired:
    'Vui lòng đăng nhập tài khoản Rate.vn để gửi báo cáo.',
  baitReportSignInCta: 'Đăng nhập ngay',
  baitReportEligibilityError:
    'Tài khoản cần xác thực email/SĐT và hoạt động ít nhất 7 ngày để gửi báo cáo chống tố ảo.',
  baitReportDismissedError:
    'Báo cáo này đã được kiểm duyệt xử lý và không thể chỉnh sửa lại.',
  baitReportRateLimitError:
    'Bạn đã đạt giới hạn 10 lượt báo cáo trong 24 giờ qua. Vui lòng thử lại sau.',
  baitReportGenericError:
    'Không thể gửi báo cáo lúc này. Vui lòng thử lại sau.',
} as const;

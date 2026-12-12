/**
 * Lean static copy of `locales/en.json#baitReport` so Turbopack emits a ~2 KB
 * lazy chunk instead of bundling the full 200+ KB `en.json` when the bait
 * price report modal is opened on `/merchants/[id]` (DOS/Rate#3741).
 *
 * Parity with `apps/web/locales/en.json` is enforced by
 * `apps/web/src/components/merchants/__tests__/merchant-cwv-payload.test.ts`.
 */
export const baitReport = {
  baitReportButton: 'Report bait price / OOS',
  baitReportCompactButton: 'Report bait',
  baitReportModalTitle: 'Report SEO bait price / fake stock',
  baitReportSelectReason: 'What happened when you contacted this shop?',
  baitReportReasonOos:
    'Listed in stock online, but messaged/called and told out of stock',
  baitReportReasonHigherPrice:
    'Listed low online, but quoted a higher actual price on inquiry',
  baitReportReasonSwitchModel:
    'Advertised a hot model then pushed a different / used / locked unit',
  baitReportQuotedPriceLabel: 'Actual price quoted by shop (VND, optional):',
  baitReportQuotedPricePlaceholder: 'e.g. 18500000',
  baitReportNoteLabel:
    'Short note for moderation (optional, never shown publicly):',
  baitReportNotePlaceholder:
    'e.g. Asked about 256GB model and was told it is unavailable...',
  baitReportAntiAbuseHint:
    'Anti-abuse protection: requires a verified account at least 7 days old; 1 unique vote per buyer per shop; public warning only appears once at least 3 independent buyers report within 90 days.',
  baitReportAlreadyActive:
    'You already have an active report for this item. You can update the reason or retract it below.',
  baitReportSubmit: 'Submit report',
  baitReportSubmitting: 'Submitting...',
  baitReportRetractButton: 'Retract report',
  baitReportClose: 'Close',
  baitReportSubmittedSuccess:
    'Your report has been recorded. Public warnings appear once at least 3 independent buyers report within 90 days.',
  baitReportRetractedSuccess: 'Your report has been retracted.',
  baitReportAuthRequired:
    'Please sign in to your Rate.vn account to submit a report.',
  baitReportSignInCta: 'Sign in now',
  baitReportEligibilityError:
    'Your account must have a verified email or phone and be at least 7 days old to submit bait-price reports.',
  baitReportDismissedError:
    'This report was resolved by moderation and cannot be modified.',
  baitReportRateLimitError:
    'You have reached the limit of 10 reports per 24 hours. Please try again later.',
  baitReportGenericError:
    'Could not submit your report right now. Please try again.',
} as const;

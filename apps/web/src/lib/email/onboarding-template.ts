export type OnboardingEmailLocale = 'vi' | 'en' | 'cs';

export interface RenderOnboardingEmailInput {
  locale?: unknown;
  displayName?: string | null;
  unsubscribeUrl: string;
  siteUrl?: string;
}

export interface RenderedOnboardingEmail {
  locale: OnboardingEmailLocale;
  subject: string;
  preheader: string;
  html: string;
  text: string;
}

interface OnboardingLocaleCopy {
  lang: OnboardingEmailLocale;
  subject: string;
  preheader: string;
  headerTag: string;
  greetingWithName: (safeName: string) => string;
  greetingGeneric: string;
  introHtml: string;
  introText: string;
  v1Title: string;
  v1Desc: string;
  v2Title: string;
  v2Desc: string;
  v3Title: string;
  v3Desc: string;
  ctaLabel: string;
  extBoxHtml: string;
  extBoxText: string;
  extLinkLabel: string;
  footerNoteHtml: string;
  footerNoteText: string;
  unsubLinkLabel: string;
  privacyLinkLabel: string;
  rewardsLinkLabel: string;
}

const DEFAULT_SITE_URL = 'https://rate.vn';
const MAX_DISPLAY_NAME_LENGTH = 60;
const MAX_LOCALE_INPUT_LENGTH = 64;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const WHITESPACE_COLLAPSE_RE = /\s+/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const LOCALE_COPY: Record<OnboardingEmailLocale, OnboardingLocaleCopy> = {
  vi: {
    lang: 'vi',
    subject:
      'Chào mừng bạn đến với Rate.vn - Mua sắm minh bạch, tránh giảm giá ảo',
    preheader:
      'Xem lịch sử giá thật, canh deal tự động, hỏi Ask Rate AI và kiểm chứng xuất xứ sản phẩm.',
    headerTag: 'Mua sắm minh bạch',
    greetingWithName: (name) => `Chào ${name}, mừng bạn đến với Rate.vn!`,
    greetingGeneric: 'Chào bạn, mừng bạn đến với Rate.vn!',
    introHtml:
      'Tài khoản DOS.ID của bạn đã sẵn sàng trên <strong>Rate.vn</strong>. Từ hôm nay, bạn có thể kiểm tra giá thật, nguồn gốc sản phẩm và đánh giá người mua trước mọi quyết định chi tiêu chỉ trong vài giây.',
    introText:
      'Tài khoản DOS.ID của bạn đã sẵn sàng trên Rate.vn. Từ hôm nay, bạn có thể kiểm tra giá thật, nguồn gốc sản phẩm và đánh giá người mua trước mọi quyết định chi tiêu chỉ trong vài giây.',
    v1Title: 'Lọc giảm giá ảo & Xem lịch sử giá thật',
    v1Desc:
      'Theo dõi biểu đồ biến động giá thực tế nhiều tháng từ các sàn và nhà bán lẻ uy tín để phân biệt ngay deal hời thật với chiêu trò nâng giá rồi giảm.',
    v2Title: 'Canh giá mục tiêu & Hỏi trợ lý Ask Rate AI',
    v2Desc:
      'Lưu sản phẩm vào Watchlist để nhận thông báo khi chạm mức giá mong muốn, hoặc hỏi trực tiếp Ask Rate AI để so sánh ưu nhược điểm nhanh gọn trước khi mua.',
    v3Title: 'Kiểm chứng xuất xứ & Đánh giá nhận thưởng',
    v3Desc:
      'Tra cứu xuất xứ sản phẩm có bằng chứng rõ ràng, xem xếp hạng cộng đồng chuẩn 5 sao (★ 4,8) và tích điểm đổi quà tại Rewards khi chia sẻ trải nghiệm mua thật.',
    ctaLabel: 'Khám phá Rate.vn ngay',
    extBoxHtml:
      '<strong>Mẹo mua sắm nhanh hơn:</strong> Cài đặt tiện ích trình duyệt Rate Extension để soi lịch sử giá ngay khi đang lướt Shopee, Lazada, Tiki.',
    extBoxText:
      'Mẹo mua sắm nhanh hơn: Cài đặt tiện ích trình duyệt Rate Extension để soi lịch sử giá ngay khi đang lướt Shopee, Lazada, Tiki.',
    extLinkLabel: 'Xem Rate Extension ->',
    footerNoteHtml:
      'Đây là email chào mừng gửi 1 lần duy nhất từ <strong>Rate.vn</strong> (<code>hello@rate.vn</code>) khi bạn lần đầu đăng nhập, hoàn toàn tách biệt với email xác thực/bảo mật tài khoản DOS.ID (<code>no-reply@dos.me</code>). Nếu cần hỗ trợ, chỉ cần trả lời trực tiếp email này tới <code>support@rate.vn</code>.',
    footerNoteText:
      'Đây là email chào mừng gửi 1 lần duy nhất từ Rate.vn (hello@rate.vn) khi bạn lần đầu đăng nhập, hoàn toàn tách biệt với email xác thực/bảo mật tài khoản DOS.ID (no-reply@dos.me). Nếu cần hỗ trợ, chỉ cần trả lời trực tiếp email này tới support@rate.vn.',
    unsubLinkLabel: 'Hủy đăng ký nhận tin trong 1 chạm',
    privacyLinkLabel: 'Chính sách bảo mật',
    rewardsLinkLabel: 'Trung tâm Rewards',
  },
  en: {
    lang: 'en',
    subject: 'Welcome to Rate.vn - Shop smarter with real price history',
    preheader:
      'Track real price drops, verify product origin, ask Rate AI, and read 5-star buyer reviews.',
    headerTag: 'Transparent Shopping',
    greetingWithName: (name) => `Hi ${name}, welcome to Rate.vn!`,
    greetingGeneric: 'Welcome to Rate.vn!',
    introHtml:
      'Your DOS.ID account is ready on <strong>Rate.vn</strong>. Starting today, you can check real price history, verified product origin, and authentic buyer reviews before every purchase in seconds.',
    introText:
      'Your DOS.ID account is ready on Rate.vn. Starting today, you can check real price history, verified product origin, and authentic buyer reviews before every purchase in seconds.',
    v1Title: 'Spot fake discounts & real price history',
    v1Desc:
      'Inspect multi-month price charts across major marketplaces and trusted retailers so you immediately know whether a deal is genuine.',
    v2Title: 'Target price alerts & Ask Rate AI',
    v2Desc:
      'Save products to your Watchlist for automatic drop alerts, or ask Rate AI to compare specs, pros, and cons before buying.',
    v3Title: 'Verified product origin & review rewards',
    v3Desc:
      'Check evidence-backed country of origin, browse 5-star community ratings (★ 4.8), and earn Rewards points when sharing real buyer reviews.',
    ctaLabel: 'Explore Rate.vn',
    extBoxHtml:
      '<strong>Shop even faster:</strong> Install the Rate Browser Extension to see real price history right while browsing online stores.',
    extBoxText:
      'Shop even faster: Install the Rate Browser Extension to see real price history right while browsing online stores.',
    extLinkLabel: 'Get Rate Extension ->',
    footerNoteHtml:
      'This is a one-time welcome email from <strong>Rate.vn</strong> (<code>hello@rate.vn</code>) on your first visit, completely separate from DOS.ID account security emails (<code>no-reply@dos.me</code>). Reply directly to reach <code>support@rate.vn</code>.',
    footerNoteText:
      'This is a one-time welcome email from Rate.vn (hello@rate.vn) on your first visit, completely separate from DOS.ID account security emails (no-reply@dos.me). Reply directly to reach support@rate.vn.',
    unsubLinkLabel: 'One-click unsubscribe',
    privacyLinkLabel: 'Privacy Policy',
    rewardsLinkLabel: 'Rewards Hub',
  },
  cs: {
    lang: 'cs',
    subject: 'Vítejte na Rate.vn - Nakupujte chytře se skutečnou historií cen',
    preheader:
      'Odhalte falešné slevy, sledujte cílové ceny, zeptejte se Ask Rate AI a ověřte původ zboží.',
    headerTag: 'Transparentní nákupy',
    greetingWithName: (name) => `Ahoj ${name}, vítejte na Rate.vn!`,
    greetingGeneric: 'Vítejte na Rate.vn!',
    introHtml:
      'Váš účet DOS.ID je na <strong>Rate.vn</strong> připraven. Ode dneška můžete během pár sekund ověřit skutečnou historii cen, původ produktu i hodnocení reálných kupujících.',
    introText:
      'Váš účet DOS.ID je na Rate.vn připraven. Ode dneška můžete během pár sekund ověřit skutečnou historii cen, původ produktu i hodnocení reálných kupujících.',
    v1Title: 'Odhalte falešné slevy a reálnou historii cen',
    v1Desc:
      'Prohlédněte si dlouhodobý vývoj cen u ověřených prodejců a okamžitě rozlište skutečnou slevu od uměle navýšené ceny.',
    v2Title: 'Hlídání cílové ceny a Ask Rate AI',
    v2Desc:
      'Uložte si produkty do Watchlistu pro upozornění na pokles ceny, nebo se zeptejte asistenta Ask Rate AI na rychlé srovnání před nákupem.',
    v3Title: 'Ověření původu a odměny za recenze',
    v3Desc:
      'Zkontrolujte doložený původ zboží, prohlédněte si 5hvězdičková hodnocení komunity (★ 4,8) a sbírejte body v Rewards za pravdivé recenze.',
    ctaLabel: 'Prozkoumat Rate.vn',
    extBoxHtml:
      '<strong>Nakupujte ještě rychleji:</strong> Nainstalujte si rozšíření Rate Extension a sledujte historii cen přímo při prohlížení e-shopů.',
    extBoxText:
      'Nakupujte ještě rychleji: Nainstalujte si rozšíření Rate Extension a sledujte historii cen přímo při prohlížení e-shopů.',
    extLinkLabel: 'Zobrazit Rate Extension ->',
    footerNoteHtml:
      'Toto je jednorázový uvítací e-mail od <strong>Rate.vn</strong> (<code>hello@rate.vn</code>) při vašem prvním přihlášení, zcela oddělený od bezpečnostních e-mailů DOS.ID (<code>no-reply@dos.me</code>). Odpovědi směřují na <code>support@rate.vn</code>.',
    footerNoteText:
      'Toto je jednorázový uvítací e-mail od Rate.vn (hello@rate.vn) při vašem prvním přihlášení, zcela oddělený od bezpečnostních e-mailů DOS.ID (no-reply@dos.me). Odpovědi směřují na support@rate.vn.',
    unsubLinkLabel: 'Odhlásit jedním kliknutím',
    privacyLinkLabel: 'Ochrana soukromí',
    rewardsLinkLabel: 'Centrum Rewards',
  },
};

function stripLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

export function escapeEmailHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function normalizeOnboardingEmailLocale(
  rawLocale: unknown
): OnboardingEmailLocale {
  if (typeof rawLocale !== 'string' || rawLocale.length === 0) {
    return 'vi';
  }
  const bounded =
    rawLocale.length > MAX_LOCALE_INPUT_LENGTH
      ? rawLocale.slice(0, MAX_LOCALE_INPUT_LENGTH)
      : rawLocale;
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim()
    .toLowerCase();
  if (!cleaned) return 'vi';
  const primary = cleaned.split(/[-_]/)[0] ?? '';
  if (primary === 'en') return 'en';
  if (primary === 'cs') return 'cs';
  return 'vi';
}

export function sanitizeEmailDisplayName(rawName: unknown): string | null {
  if (typeof rawName !== 'string') return null;
  const cleaned = stripLoneSurrogates(rawName)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .replace(WHITESPACE_COLLAPSE_RE, ' ')
    .trim();
  if (!cleaned) return null;
  // Never echo an email address into a greeting as a display name.
  if (cleaned.includes('@')) return null;
  const clipped =
    cleaned.length > MAX_DISPLAY_NAME_LENGTH
      ? cleaned.slice(0, MAX_DISPLAY_NAME_LENGTH).trim()
      : cleaned;
  return clipped || null;
}

function normalizeEmailOrigin(rawOrigin: unknown): string {
  if (typeof rawOrigin !== 'string') return DEFAULT_SITE_URL;
  const cleaned = stripLoneSurrogates(rawOrigin)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned) return DEFAULT_SITE_URL;
  try {
    const parsed = new URL(cleaned);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      !parsed.hostname
    ) {
      return DEFAULT_SITE_URL;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_SITE_URL;
  }
}

function sanitizeEmailHref(rawUrl: unknown, fallback: string): string {
  if (typeof rawUrl !== 'string') return fallback;
  const cleaned = stripLoneSurrogates(rawUrl)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned || /\s/.test(cleaned)) return fallback;
  try {
    const parsed = new URL(cleaned);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      !parsed.hostname
    ) {
      return fallback;
    }
    return parsed.toString();
  } catch {
    return fallback;
  }
}

/**
 * Renders dark-mode friendly HTML and plain-text onboarding emails for
 * Rate.vn in `vi`, `en`, or `cs`.
 */
export function renderOnboardingEmail(
  input: RenderOnboardingEmailInput
): RenderedOnboardingEmail {
  const locale = normalizeOnboardingEmailLocale(input.locale);
  const copy = LOCALE_COPY[locale];
  const origin = normalizeEmailOrigin(input.siteUrl);
  const homeUrl = origin;
  const extensionUrl = `${origin}/developers`;
  const privacyUrl = `${origin}/privacy-policy`;
  const rewardsUrl = `${origin}/rewards`;
  const safeUnsubUrl = sanitizeEmailHref(
    input.unsubscribeUrl,
    `${origin}/email/unsubscribed`
  );

  const cleanName = sanitizeEmailDisplayName(input.displayName);
  const greetingText = cleanName
    ? copy.greetingWithName(cleanName)
    : copy.greetingGeneric;
  const greetingHtml = escapeEmailHtml(greetingText);

  const safeHomeHref = escapeEmailHtml(homeUrl);
  const safeExtHref = escapeEmailHtml(extensionUrl);
  const safePrivacyHref = escapeEmailHtml(privacyUrl);
  const safeRewardsHref = escapeEmailHtml(rewardsUrl);
  const safeUnsubHref = escapeEmailHtml(safeUnsubUrl);

  const html = `<!DOCTYPE html>
<html lang="${copy.lang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light dark" />
  <meta name="supported-color-schemes" content="light dark" />
  <title>${escapeEmailHtml(copy.subject)}</title>
  <style>
    :root { color-scheme: light dark; supported-color-schemes: light dark; }
    @media (prefers-color-scheme: dark) {
      .rate-outer { background-color: #0b0d10 !important; }
      .rate-card { background-color: #161a20 !important; border-color: #282f3a !important; }
      .rate-heading { color: #f9fafb !important; }
      .rate-muted { color: #b5bdc9 !important; }
      .rate-item { background-color: #1d222a !important; border-color: #2b323d !important; }
      .rate-item-title { color: #f3f4f6 !important; }
      .rate-item-desc { color: #9ca3af !important; }
      .rate-ext-box { background-color: #261618 !important; border-color: #5c2325 !important; color: #d1d5db !important; }
      .rate-footer { background-color: #12151a !important; border-top-color: #252b34 !important; color: #8b94a3 !important; }
      .rate-footer a { color: #b5bdc9 !important; }
    }
  </style>
</head>
<body class="rate-outer" style="margin:0;padding:0;background-color:#eceff3;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeEmailHtml(copy.preheader)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" class="rate-outer" style="background-color:#eceff3;">
    <tr>
      <td align="center" style="padding:28px 16px 36px;">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" class="rate-card" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #d9dfe8;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="background-color:#111317;border-bottom:3px solid #FF2E29;padding:20px 26px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td align="left" valign="middle">
                    <span style="display:inline-block;width:30px;height:30px;line-height:30px;text-align:center;border-radius:8px;background-color:#FF2E29;color:#ffffff;font-size:15px;font-weight:900;vertical-align:middle;">R</span>
                    <span style="margin-left:10px;color:#ffffff;font-size:18px;font-weight:900;letter-spacing:-0.02em;vertical-align:middle;">Rate.vn</span>
                  </td>
                  <td align="right" valign="middle">
                    <span style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;color:#ffb3b1;background-color:#35181a;border:1px solid #7f2626;">${escapeEmailHtml(copy.headerTag)}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 26px 24px;">
              <h1 class="rate-heading" style="margin:0 0 10px;font-size:21px;line-height:1.3;font-weight:800;letter-spacing:-0.02em;color:#111827;">${greetingHtml}</h1>
              <p class="rate-muted" style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#4b5563;">${copy.introHtml}</p>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 12px;">
                <tr>
                  <td class="rate-item" style="background-color:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;padding:14px 15px;">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                      <tr>
                        <td width="46" valign="top">
                          <span style="display:inline-block;width:34px;height:34px;line-height:34px;text-align:center;border-radius:8px;background-color:#fee2e2;color:#FF2E29;font-size:15px;font-weight:900;">&#8363;</span>
                        </td>
                        <td valign="top">
                          <p class="rate-item-title" style="margin:0 0 3px;font-size:15px;font-weight:800;color:#111827;">${escapeEmailHtml(copy.v1Title)}</p>
                          <p class="rate-item-desc" style="margin:0;font-size:13.5px;line-height:1.5;color:#4b5563;">${escapeEmailHtml(copy.v1Desc)}</p>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 12px;">
                <tr>
                  <td class="rate-item" style="background-color:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;padding:14px 15px;">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                      <tr>
                        <td width="46" valign="top">
                          <span style="display:inline-block;width:34px;height:34px;line-height:34px;text-align:center;border-radius:8px;background-color:#e0f2fe;color:#0284c7;font-size:13px;font-weight:900;">AI</span>
                        </td>
                        <td valign="top">
                          <p class="rate-item-title" style="margin:0 0 3px;font-size:15px;font-weight:800;color:#111827;">${escapeEmailHtml(copy.v2Title)}</p>
                          <p class="rate-item-desc" style="margin:0;font-size:13.5px;line-height:1.5;color:#4b5563;">${escapeEmailHtml(copy.v2Desc)}</p>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 22px;">
                <tr>
                  <td class="rate-item" style="background-color:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;padding:14px 15px;">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                      <tr>
                        <td width="46" valign="top">
                          <span style="display:inline-block;width:34px;height:34px;line-height:34px;text-align:center;border-radius:8px;background-color:#dcfce7;color:#16a34a;font-size:15px;font-weight:900;">&#9733;</span>
                        </td>
                        <td valign="top">
                          <p class="rate-item-title" style="margin:0 0 3px;font-size:15px;font-weight:800;color:#111827;">${escapeEmailHtml(copy.v3Title)}</p>
                          <p class="rate-item-desc" style="margin:0;font-size:13.5px;line-height:1.5;color:#4b5563;">${escapeEmailHtml(copy.v3Desc)}</p>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 18px;">
                <tr>
                  <td align="center">
                    <a href="${safeHomeHref}" style="display:inline-block;background-color:#FF2E29;color:#ffffff;text-decoration:none;font-weight:800;font-size:15px;padding:13px 28px;border-radius:10px;">${escapeEmailHtml(copy.ctaLabel)}</a>
                  </td>
                </tr>
              </table>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td class="rate-ext-box" style="background-color:#fff5f5;border:1px solid #fecaca;border-radius:10px;padding:13px 16px;font-size:13.5px;line-height:1.5;color:#374151;">
                    ${copy.extBoxHtml}
                    <div style="margin-top:8px;">
                      <a href="${safeExtHref}" style="color:#FF2E29;font-weight:800;text-decoration:underline;">${escapeEmailHtml(copy.extLinkLabel)}</a>
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="rate-footer" style="background-color:#f9fafb;border-top:1px solid #e5e7eb;padding:18px 26px 22px;font-size:12.5px;line-height:1.55;color:#6b7280;">
              <p style="margin:0 0 10px;">${copy.footerNoteHtml}</p>
              <p style="margin:0;">
                <a href="${safeUnsubHref}" style="color:#6b7280;text-decoration:underline;">${escapeEmailHtml(copy.unsubLinkLabel)}</a>
                &nbsp;&middot;&nbsp;
                <a href="${safePrivacyHref}" style="color:#6b7280;text-decoration:underline;">${escapeEmailHtml(copy.privacyLinkLabel)}</a>
                &nbsp;&middot;&nbsp;
                <a href="${safeRewardsHref}" style="color:#6b7280;text-decoration:underline;">${escapeEmailHtml(copy.rewardsLinkLabel)}</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    greetingText,
    '',
    copy.introText,
    '',
    `- ${copy.v1Title}: ${copy.v1Desc}`,
    `- ${copy.v2Title}: ${copy.v2Desc}`,
    `- ${copy.v3Title}: ${copy.v3Desc}`,
    '',
    `${copy.ctaLabel}: ${homeUrl}`,
    '',
    `${copy.extBoxText} ${extensionUrl}`,
    '',
    '----------------------------------------',
    copy.footerNoteText,
    `${copy.unsubLinkLabel}: ${safeUnsubUrl}`,
    `${copy.privacyLinkLabel}: ${privacyUrl}`,
    `${copy.rewardsLinkLabel}: ${rewardsUrl}`,
  ].join('\n');

  return {
    locale,
    subject: copy.subject,
    preheader: copy.preheader,
    html,
    text,
  };
}

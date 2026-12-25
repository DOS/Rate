/**
 * Listing physical condition detection (new vs already-activated / like-new /
 * refurbished / used), shared between the importer ingest gate and Rate Web
 * defense-in-depth guards (Audit C6, DOS/Rate#1430, DOS/Rate#4818).
 *
 * Plain functions and constants only: no zod and no Supabase client, so client
 * components can import `@repo/shared-data/rules` without pulling either into
 * the browser bundle.
 */

export type ProductCondition = 'new' | 'like_new_99' | 'used' | 'refurbished';

const MAX_CONDITION_TITLE_LENGTH = 2000;
const MAX_CONDITION_DESCRIPTION_LENGTH = 20_000;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeConditionText(
  raw: unknown,
  maxLen: number,
  preserveNewlines: boolean
): string {
  if (typeof raw !== 'string') return '';
  const bounded = raw.slice(0, maxLen).replace(LONE_SURROGATE_RE, '');
  const cleaned = preserveNewlines
    ? bounded
        .replace(/[^\S\n\r]+/g, ' ')
        .replace(/(?:(?![\n\r])\p{Cc})+/gu, ' ')
    : bounded.replace(/\p{Cc}+/gu, ' ');
  return cleaned.normalize('NFC');
}

/**
 * A trade-in offer for the buyer's old device, which says nothing about the listing's own:
 * a trade-in verb right before "(máy|điện thoại) cũ" ("thu mua máy cũ", "lên đời máy cũ",
 * "trợ giá máy cũ", "hỗ trợ đổi máy cũ"), or "cũ" right before "lên đời" or "đổi/lấy mới"
 * ("thu cũ đổi mới", "máy cũ lên đời"). A few filler words or an amount ("2 triệu") may sit
 * between verb and device, and a hyphen, colon or comma may separate the words. "Mới" is not
 * a trade-in when a number or a warranty term follows it ("đổi mới 99%", "đổi mới trong 30
 * ngày"), and a bare "hỗ trợ" is not a trade-in verb ("hỗ trợ máy cũ").
 */
const SEP = String.raw`[\s\-:,]*`;
const OLD_DEVICE = String.raw`(?:(?:máy|điện\s*thoại|đt)${SEP})?cũ`;
const TRADE_IN_FILLER = String.raw`(?:(?:từ|cho|mọi|các|bằng|khi|lại|giá\s*cao|\d+(?:[.,]\d+)?\s*(?:triệu|tr|k|đ))${SEP})*`;
const TRADE_IN_TO_NEW = String.raw`(?:lên${SEP}đời|(?:lấy|đổi|sang)${SEP}(?:(?:máy|điện\s*thoại)${SEP})?mới(?!\s*(?:\d|trong|sau|nếu|khi)))`;
const TRADE_IN_PHRASE = new RegExp(
  String.raw`(?:(?:hỗ\s*trợ${SEP})?(?:thu(?:\s*mua)?|đổi|lên${SEP}đời)|trợ\s*giá)${SEP}` +
    TRADE_IN_FILLER +
    OLD_DEVICE +
    String.raw`(?:${SEP}${TRADE_IN_TO_NEW})?` +
    '|' +
    OLD_DEVICE +
    SEP +
    TRADE_IN_TO_NEW,
  'gi'
);

/**
 * Wording of a unit whose warranty is already running (DOS/Rate#4818): "(kích t12)", "kích hoạt
 * tháng 12", "kích BH", "đã kích", "đã kích hoạt", "đã active", "máy kích", "active online".
 * A title hit rejects the listing, so the rule prefers a miss to a new device dropped: the title
 * must name a phone, tablet, watch or Apple device, and the clause around the phrase must not
 * negate it ("chưa hề kích BH"), offer it ("hỗ trợ kích BH", "tặng ... kích hoạt tháng 12",
 * "kích hoạt tháng 12, tặng Care+", "kích hoạt tháng 12 giảm 500K") or say it of a licence
 * (including parenthetical notes like "Office bản quyền (đã kích hoạt)") or a SIM.
 */
const WORD_START = String.raw`(?<![\p{L}\p{N}])`;
const WORD_END = String.raw`(?![\p{L}\p{N}])`;
const MONTH = String.raw`(?:t\s*\.?|tháng)\s*(?:1[0-2]|0?[1-9])${WORD_END}`;
const WARRANTY = String.raw`(?:bh|bảo\s*hành)`;
const ACTIVATED_PHRASE = new RegExp(
  WORD_START +
    '(?:' +
    [
      String.raw`(?:k[íi]ch(?:\s*hoạt)?|(?<!(?:buds|watch|band|fit)\s*(?:\d+\s*)?)active)\s*(?:${WARRANTY}\s*)?(?:từ\s*)?${MONTH}`,
      String.raw`k[íi]ch\s*(?:hoạt\s*)?(?:${WARRANTY}\s*)?(?:1[0-2]|0?[1-9])/20\d\d${WORD_END}`,
      String.raw`k[íi]ch\s*${WARRANTY}${WORD_END}(?=\s*(?:$|[^\p{L}\p{N}\s]|(?:rồi|sẵn)${WORD_END}))`,
      String.raw`đã\s*(?:(?:được|bị)\s*)?(?:kích\s*hoạt|actived?|activated)${WORD_END}(?!\s*noise)`,
      String.raw`đã\s*(?:(?:được|bị)\s*)?kích(?=\s*(?:$|[^\p{L}\p{N}\s]|(?:online|sẵn)${WORD_END}))`,
      String.raw`máy\s*k[íi]ch(?:\s*hoạt)?${WORD_END}(?!\s*(?:hoạt${WORD_END}|(?:${WARRANTY}\s*)?(?:từ\s*)?(?:${MONTH}|(?:1[0-2]|0?[1-9])/20\d\d${WORD_END})|${WARRANTY}\s*(?:điện\s*tử|toàn\s*cầu|chính\s*hãng|\d+\s*tháng)${WORD_END}|(?:khi|lần\s*đầu|sau\s*khi|tại\s*(?:shop|cửa\s*hàng)|trực\s*tiếp\s*khi)${WORD_END}|(?:điện|cá|nổ|sóng|bình|pin|từ|lực|thước|cỡ|ứng|thích|wi-?fi|mạng|[345]g)${WORD_END}))`,
      String.raw`(?<!(?:buds|watch|band|fit)\s*(?:\d+\s*)?)active\s*online${WORD_END}`,
    ].join('|') +
    ')',
  'giu'
);
const ACTIVATED_DEVICE = new RegExp(
  `${WORD_START}(?:điện\\s*thoại|smartphone|máy\\s*tính\\s*bảng|tablet|iphone|ipad|macbook|airpods|apple\\s*watch|galaxy|samsung\\s*(?:[samf]\\s?\\d{1,2}|note|tab|z\\s*(?:fold|flip))|motorola|iqoo|xperia|nothing\\s*phone|xiaomi|redmi|poco|oppo|vivo|realme|honor|oneplus|pixel|nokia|tecno|infinix)(?!\\p{L})`,
  'iu'
);
const NOT_ACTIVATED_BEFORE = new RegExp(
  `${WORD_START}(?:chưa|không|ko|k|chẳng|hỗ\\s*trợ|giúp|tự|sẽ|cần|cách|để|nếu|khi|có\\s*thể|tặng|kèm|nhận|mua|giảm|deal|ưu\\s*đãi|miễn\\s*phí|hướng\\s*dẫn|đăng\\s*ký|tem|qr|win(?:dows)?|office|bản\\s*quyền|(?<!(?:2|dual|hai)\\s*)e?sim)${WORD_END}`,
  'iu'
);
const NOT_ACTIVATED_AFTER = new RegExp(
  `${WORD_START}(?:win(?:dows)?|office|microsoft|bản\\s*quyền|key|e?sim|gói|data|tài\\s*khoản|cloud)${WORD_END}`,
  'iu'
);
/**
 * Activation-promo exemptions (non-past-tense month activation incentives only):
 * - Base same-clause/dash rewards ("Kích T12 - Nhận Ngay Samsung Care+",
 *   "(Kích hoạt từ tháng 12) nhận e-voucher") apply only to month-activation
 *   phrases (never past-tense "đã ...", "kích BH", "máy kích", or "active online").
 * - Extended comma-separated rewards and discounts ("Kích hoạt tháng 12, tặng
 *   Care+", "Kích hoạt tháng 12 giảm 500K") apply only to the full non-parenthetical
 *   "kích hoạt ... <month>" form so "(kích t12), tặng ốp" and "(kích t12) giảm 500K"
 *   remain flagged as activated units.
 */
const MONTH_ACTIVATION_MATCH = new RegExp(
  `^(?:k[íi]ch(?:\\s*hoạt)?|active)\\s*(?:${WARRANTY}\\s*)?(?:từ\\s*)?(?:${MONTH}|(?:1[0-2]|0?[1-9])/20\\d\\d)${WORD_END}`,
  'iu'
);
const FULL_KICH_HOAT_MONTH_MATCH = new RegExp(
  `^k[íi]ch\\s*hoạt\\s*(?:${WARRANTY}\\s*)?(?:từ\\s*)?(?:${MONTH}|(?:1[0-2]|0?[1-9])/20\\d\\d)${WORD_END}`,
  'iu'
);
const BASE_PROMO_REWARD_IN_CLAUSE = new RegExp(
  `${WORD_START}(?:nhận|tặng|ưu\\s*đãi)${WORD_END}`,
  'iu'
);
const BASE_PROMO_REWARD_NEXT = /^[\s-]+(?:nhận|tặng|ưu\s*đãi)(?!\p{L})/iu;
const FULL_KICH_HOAT_PAREN_REWARD_NEXT =
  /^[\s)\]}]+(?:nhận|tặng|ưu\s*đãi)(?!\p{L})/iu;
const FULL_KICH_HOAT_PROMO_IN_CLAUSE = new RegExp(
  `${WORD_START}(?:nhận|tặng|giảm|ưu\\s*đãi)${WORD_END}`,
  'iu'
);
const FULL_KICH_HOAT_PROMO_NEXT =
  /^[\s,-]+(?:nhận|tặng|giảm|ưu\s*đãi)(?!\p{L})/iu;
const CLAUSE_BREAK = /[,.;:|()[\]{}+!\n]|\s-\s/u;
const NON_PAREN_BREAK = /[,.;:|+!\n)\]}]|\s-\s/u;
const SOFTWARE_OR_SIM_PAREN_CONTEXT = new RegExp(
  `${WORD_START}(?:win(?:dows)?|office|microsoft|bản\\s*quyền|phần\\s*mềm|(?:tặng|kèm|miễn\\s*phí|free|combo)\\s*(?:(?:\\d+\\s*)?(?:gói|thẻ|chiếc|cái)\\s*)?(?:\\d+\\s*)?(?:(?:nano|micro)[\\s-]*)?e?sim|(?<!(?:2|dual|hai|1|bản|hỗ\\s*trợ|khe|khay|nano|micro)[\\s-]+)e?sim\\s*(?:4g|5g|data|du\\s*lịch|viettel|vina(?:phone)?|mobi(?:fone)?))${WORD_END}`,
  'iu'
);
const PAREN_SOFTWARE_ACTIVATED_MATCH =
  /^đã\s*(?:(?:được|bị)\s*)?(?:k[íi]ch(?:\s*hoạt)?|actived?|activated)$/iu;
const DEVICE_WARRANTY_OR_MONTH_TOKEN = new RegExp(
  `(?:${WORD_START}${WARRANTY}${WORD_END}|${WORD_START}${MONTH}|${WORD_START}(?:1[0-2]|0?[1-9])/20\\d\\d${WORD_END}|${WORD_START}online${WORD_END})`,
  'iu'
);

/** Only the full sentence counts in a description: return terms there also say "đã ACTIVE". */
const ACTIVATED_SENTENCE = new RegExp(
  String.raw`${WORD_START}đã\s*được\s*kích\s*hoạt\s*bảo\s*hành${WORD_END}`,
  'giu'
);
const NOT_ACTIVATED_SENTENCE_BEFORE = new RegExp(
  `${WORD_START}(?:chưa|không|nếu|khi|có\\s*thể|hoặc|trường\\s*hợp|đổi|trả|hoàn|với|cho|những|các|mọi)${WORD_END}`,
  'iu'
);
const NOT_ACTIVATED_SENTENCE_AFTER = new RegExp(
  `${WORD_START}(?:không|miễn|chưa)${WORD_END}`,
  'iu'
);
/** A policy heading ("Không áp dụng đổi trả:") governs the bullet under it. */
const DESCRIPTION_LEAD_BREAK = /[,.;|()[\]{}+!]/u;
const CLAUSE_WINDOW = 80;

/** True when `phrase` occurs in a clause that neither `before` nor `after` disarms. */
function statesActivated(
  text: string,
  phrase: RegExp,
  before: RegExp,
  after: RegExp,
  leadBreak = CLAUSE_BREAK,
  allowTitlePromoAndSoftwareParen = false
): boolean {
  for (const match of text.matchAll(phrase)) {
    const end = match.index + match[0].length;
    const lead = text.slice(
      Math.max(0, match.index - CLAUSE_WINDOW),
      match.index
    );
    const tail = text.slice(end, end + CLAUSE_WINDOW);
    const clauseLead = lead.split(leadBreak).at(-1) ?? '';
    const clauseTail = tail.split(CLAUSE_BREAK)[0] ?? '';
    // "Chưa qua sử dụng" describes the unit's use, not its warranty.
    const ownLead = clauseLead.replace(/chưa\s*(?:qua\s*)?sử\s*dụng/giu, ' ');
    if (before.test(ownLead) || after.test(clauseTail)) continue;

    if (allowTitlePromoAndSoftwareParen) {
      const matched = match[0];
      const startsInParen = !/\S/.test(clauseLead) && /[([]\s*$/.test(lead);
      const isFullKichHoatMonth = FULL_KICH_HOAT_MONTH_MATCH.test(matched);
      if (isFullKichHoatMonth) {
        if (
          (!startsInParen &&
            (FULL_KICH_HOAT_PROMO_IN_CLAUSE.test(clauseTail) ||
              FULL_KICH_HOAT_PROMO_NEXT.test(tail))) ||
          FULL_KICH_HOAT_PAREN_REWARD_NEXT.test(tail)
        ) {
          continue;
        }
      } else if (
        MONTH_ACTIVATION_MATCH.test(matched) &&
        (BASE_PROMO_REWARD_IN_CLAUSE.test(clauseTail) ||
          BASE_PROMO_REWARD_NEXT.test(tail))
      ) {
        continue;
      }
      // Preserve software license and bundled SIM/eSIM context across
      // parenthetical activation notes such as "MacBook Air M1 256GB cài sẵn
      // Office bản quyền (đã kích hoạt)" and "iPhone 16 tặng SIM 4G (đã kích
      // hoạt)", while never disarming device-only tags like "(kích t12)",
      // "(kích BH)", "(máy kích)", "(active online)", "(đã kích BH)", or
      // dual-SIM device specs like "iPhone 16 2 SIM (đã kích hoạt)".
      if (
        startsInParen &&
        PAREN_SOFTWARE_ACTIVATED_MATCH.test(matched) &&
        !DEVICE_WARRANTY_OR_MONTH_TOKEN.test(clauseTail)
      ) {
        const beforeParen = lead.replace(/[([]\s*$/, '');
        const parentClause = beforeParen.split(NON_PAREN_BREAK).at(-1) ?? '';
        if (SOFTWARE_OR_SIM_PAREN_CONTEXT.test(parentClause)) {
          continue;
        }
      }
    }

    return true;
  }
  return false;
}

function isActivatedListingTitleImpl(title: unknown): boolean {
  const cleanTitle = sanitizeConditionText(
    title,
    MAX_CONDITION_TITLE_LENGTH,
    false
  ).replace(TRADE_IN_PHRASE, ' ');
  if (!cleanTitle.trim()) return false;
  return (
    ACTIVATED_DEVICE.test(cleanTitle) &&
    statesActivated(
      cleanTitle,
      ACTIVATED_PHRASE,
      NOT_ACTIVATED_BEFORE,
      NOT_ACTIVATED_AFTER,
      CLAUSE_BREAK,
      true
    )
  );
}

/**
 * True when a listing title indicates an already warranty-activated retail
 * device (DOS/Rate#4818), while leaving new-device activation promos and
 * bundled software licenses untouched.
 */
export function isActivatedListingTitle(title: unknown): boolean {
  return isActivatedListingTitleImpl(title);
}

function isActivatedDescription(description: string): boolean {
  return statesActivated(
    description,
    ACTIVATED_SENTENCE,
    NOT_ACTIVATED_SENTENCE_BEFORE,
    NOT_ACTIVATED_SENTENCE_AFTER,
    DESCRIPTION_LEAD_BREAK,
    false
  );
}

function checkExplicitConditionText(text: string): ProductCondition | null {
  if (
    /(?:\brefurbished\b|tân\s*trang|hàng\s*đổi\s*bảo\s*hành|trả\s*bảo\s*hành|\bcpo\b|certified\s*pre-?owned)/i.test(
      text
    )
  ) {
    return 'refurbished';
  }
  if (
    /(?:\blike\s*new\b|\blikenew\b|mới\s*9[5-9]%|đẹp\s*9[5-9]%|zin\s*9[5-9]%|(?:máy|ngoại\s*hình|hình\s*thức|keng|pin)\s*9[5-9]%|siêu\s*lướt|hàng\s*lướt|máy\s*lướt|hàng\s*trưng\s*bày|máy\s*trưng\s*bày|\bopen\s*box\b|đã\s*kích\s*hoạt\s*bảo\s*hành)/i.test(
      text
    )
  ) {
    return 'like_new_99';
  }
  if (
    /(?:máy\s*cũ|hàng\s*cũ|điện\s*thoại\s*cũ|đã\s*qua\s*sử\s*dụng|\bsecond\s*hand\b|\b2nd\s*hand\b|thanh\s*lý\s*máy\s*cũ|máy\s*trần\s*cũ)/i.test(
      text
    )
  ) {
    return 'used';
  }
  return null;
}

function detectProductConditionImpl(
  title: string,
  description?: string
): ProductCondition {
  const safeTitle = sanitizeConditionText(
    title,
    MAX_CONDITION_TITLE_LENGTH,
    false
  );
  const safeDesc = sanitizeConditionText(
    description,
    MAX_CONDITION_DESCRIPTION_LENGTH,
    true
  );
  const cleanTitle = safeTitle.replace(TRADE_IN_PHRASE, ' ');
  const cleanDesc = safeDesc.replace(TRADE_IN_PHRASE, ' ');

  const fromTitle = checkExplicitConditionText(cleanTitle);
  if (fromTitle) return fromTitle;
  if (
    ACTIVATED_DEVICE.test(cleanTitle) &&
    statesActivated(
      cleanTitle,
      ACTIVATED_PHRASE,
      NOT_ACTIVATED_BEFORE,
      NOT_ACTIVATED_AFTER,
      CLAUSE_BREAK,
      true
    )
  ) {
    return 'like_new_99';
  }

  const explicitlyNewInTitle =
    /(?:mới\s*100%|nguyên\s*seal|fullbox\s*nguyên\s*seal|chưa\s*active|chưa\s*kích\s*hoạt)/i.test(
      cleanTitle
    );
  if (!explicitlyNewInTitle && cleanDesc) {
    const fromDesc = checkExplicitConditionText(cleanDesc);
    if (fromDesc) return fromDesc;
    if (isActivatedDescription(cleanDesc)) return 'like_new_99';
  }

  return 'new';
}

/**
 * Detect listing physical condition from product title and optional description (Audit C6).
 * Strips promotional trade-in phrases ("thu cũ đổi mới", "thu máy cũ lên đời") before matching
 * so new retail listings offering trade-in programs are not misclassified as used devices; a
 * non-new listing is rejected at ingest (DOS/Rate#1430) and excluded from web deals/lowest-price
 * surfaces as defense in depth (DOS/Rate#4818).
 */
export function detectProductCondition(
  title: string,
  description?: string
): ProductCondition {
  return detectProductConditionImpl(title, description);
}

function isNonNewListingTitleImpl(title: unknown): boolean {
  if (typeof title !== 'string' || title.trim().length === 0) return false;
  return detectProductConditionImpl(title) !== 'new';
}

/**
 * True when a listing title indicates a non-new device (already activated,
 * like-new, open-box, refurbished, or used). Safe against non-string inputs.
 */
export function isNonNewListingTitle(title: unknown): boolean {
  return isNonNewListingTitleImpl(title);
}

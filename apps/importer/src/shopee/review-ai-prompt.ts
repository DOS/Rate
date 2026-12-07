/**
 * The prompt, output schema and checks of the review AI points job
 * (DOS/Rate#1531, Docs/Proposals/2026-11-03-ai-review-points.html).
 *
 * Plain functions only: no client, no network. The job
 * (jobs/review-ai-points.ts) decides which reviews to send, sends them through
 * the Batch API and stores what passes these checks through
 * rate.store_review_ai_points, which checks the same limits again.
 *
 * What a model sees: the category's criteria (key, Vietnamese label, a line of
 * explanation), the rules and a few made-up examples, then up to
 * REVIEWS_PER_REQUEST review texts with a temporary ref each. Never a name, a
 * user id, an order id or a link the job could leave out.
 */
import { createHash } from 'node:crypto';
import {
  comparablePoint,
  getRatingCriteria,
  getRatingCriteriaVersion,
  hasRatingCriteria,
  isEvasiveCon,
  hasContent,
  storedPoint,
  RATING_CRITERIA_VERSION,
  RATING_CRITERIA_V2_VERSION,
  RATING_CRITERIA_V3_VERSION,
  RATING_CRITERIA_V4_VERSION,
  RATING_CRITERIA_V5_VERSION,
  RATING_CRITERIA_V6_VERSION,
  RATING_CRITERIA_V7_VERSION,
  RATING_CRITERIA_V8_VERSION,
  RATING_CRITERIA_REAL_ESTATE_VERSION,
  REVIEW_POINT_MAX,
  REVIEW_POINT_MIN,
} from '@repo/shared-data/rules';

const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_AI_TEXT_SCAN_CHARS = 16_384;
const MAX_SLUG_LENGTH = 128;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function defineOwnDataProperty(target: object, key: PropertyKey, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(target, key, desc);
}

function disablePrototypeToJson<T extends object>(target: T): T {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = undefined;
  desc.configurable = true;
  desc.writable = true;
  desc.enumerable = false;
  Object.defineProperty(target, 'toJSON', desc);
  return target;
}

function appendArrayElement<T>(arr: T[], value: T): void {
  defineOwnDataProperty(arr, arr.length, value);
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayElements<T = unknown>(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): T[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  if (typeof rawLength !== 'number' || !Number.isSafeInteger(rawLength) || rawLength <= 0) {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_DENSE_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const out: T[] = [];
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, rawLength)) continue;
    if (inspected >= safeMax) break;
    inspected += 1;
    try {
      if (Object.hasOwn(value, key)) {
        appendArrayElement(out, value[Number(key)] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function toWellFormedUtf16(value: string): string {
  const maybe = value as string & { toWellFormed?: () => string };
  if (typeof maybe.toWellFormed === 'function') {
    return maybe.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function sliceCodePoints(value: string, maxUnits: number): string {
  const wellFormed = toWellFormedUtf16(value);
  if (maxUnits <= 0) return '';
  if (wellFormed.length <= maxUnits) return wellFormed;
  let end = maxUnits;
  const lastCode = wellFormed.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return wellFormed.slice(0, end);
}

function toLookupMap<V>(entries: Readonly<Record<string, V>>): ReadonlyMap<string, V> {
  const map = new Map<string, V>();
  for (const key of Object.keys(entries)) {
    if (!isUnsafeObjectKey(key) && Object.prototype.hasOwnProperty.call(entries, key)) {
      map.set(key, entries[key]!);
    }
  }
  return map;
}

/** Bump on any change to the instructions, examples or schema (design 4). */
export const REVIEW_AI_PROMPT_VERSION = 'v1';
export {
  RATING_CRITERIA_VERSION,
  RATING_CRITERIA_V2_VERSION,
  RATING_CRITERIA_V3_VERSION,
  RATING_CRITERIA_V4_VERSION,
  RATING_CRITERIA_V5_VERSION,
  RATING_CRITERIA_V6_VERSION,
  RATING_CRITERIA_V7_VERSION,
  RATING_CRITERIA_V8_VERSION,
  RATING_CRITERIA_REAL_ESTATE_VERSION,
  getRatingCriteriaVersion,
};

/** Reviews per request: one category, one instruction block (a shared prefix). */
export const REVIEWS_PER_REQUEST = 20;
/** Lines per side per review (design 2.2). */
export const AI_POINTS_PER_KIND = 3;
/** Output tokens per request: 20 reviews x ~120 tokens, with room for any reasoning. */
export const REQUEST_MAX_TOKENS = 6000;
/** Evidence length, in characters as stored (the writer takes 2 to 300). */
export const EVIDENCE_MAX = 300;

/** Text length a review needs (D3): characters and words, without emoji and repeats. */
export const REVIEW_AI_MIN_CHARS = 40;
export const REVIEW_AI_MIN_WORDS = 8;

/**
 * Models the job may use through the dos.ai gateway's Batch API (D2 as JOY
 * decided on 2026-11-04: the job calls dos.ai, not a model vendor), and their
 * dos.ai list prices in USD per million tokens (dosai.model_pricing, cents
 * per million: dos 25/150, qwen3.8-max 200/600). The gateway's Batch API
 * serves only its own and Alibaba models (dos, qwen3.8-*, deepseek-*); dos is
 * Qwen3.8 27B on DOS's own GPUs. D1's shape stays: the cheap model by
 * default, the stronger one only if the default misses the gold set (7.1).
 */
export const REVIEW_AI_MODELS = Object.freeze({
  dos: Object.freeze({ input: 0.25, output: 1.5, monthlyCapUsd: 5 }),
  'qwen3.8-max': Object.freeze({ input: 2, output: 6, monthlyCapUsd: 15 }),
} as const);
export type ReviewAiModel = keyof typeof REVIEW_AI_MODELS;
const REVIEW_AI_MODEL_MAP: ReadonlyMap<
  ReviewAiModel,
  { readonly input: number; readonly output: number; readonly monthlyCapUsd: number }
> = new Map<
  ReviewAiModel,
  { readonly input: number; readonly output: number; readonly monthlyCapUsd: number }
>([
  ['dos', REVIEW_AI_MODELS.dos],
  ['qwen3.8-max', REVIEW_AI_MODELS['qwen3.8-max']],
]);
export const DEFAULT_REVIEW_AI_MODEL: ReviewAiModel = 'dos';
/** The gateway bills Batch API lines at half the synchronous price. */
export const BATCH_DISCOUNT = 0.5;
/**
 * Cached prompt tokens, read or written, are counted at the full input price:
 * the gateway reports them (prompt_tokens_details) but its cached rates per
 * model are not published, so the job's figure is an upper bound. The
 * gateway's own ledger is the bill.
 */
export const CACHE_READ_FACTOR = 1;
export const CACHE_WRITE_FACTOR = 1;

export function isReviewAiModel(value: unknown): value is ReviewAiModel {
  return (
    typeof value === 'string' &&
    !isUnsafeObjectKey(value) &&
    Map.prototype.has.call(REVIEW_AI_MODEL_MAP, value as ReviewAiModel)
  );
}

const CLOSED_AI_CATEGORIES: ReadonlySet<string> = new Set([
  'services',
  'bank-savings',
  'internet-telecom',
  'credit-cards',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'hosting-providers',
  'telecom-providers',
]);

/** Categories the job extracts for: a criteria list, and not services (design 1). */
export function aiCategoryOpen(slug: string | null | undefined): slug is string {
  return (
    typeof slug === 'string' &&
    !isUnsafeObjectKey(slug) &&
    !Set.prototype.has.call(CLOSED_AI_CATEGORIES, slug) &&
    hasRatingCriteria(slug)
  );
}

/** The text hash the writer compares: sha256 hex of the comment in NFC. */
export function reviewTextHash(text: string): string {
  if (typeof text !== 'string') {
    throw new TypeError('reviewTextHash expected a string.');
  }
  return createHash('sha256')
    .update(toWellFormedUtf16(text).normalize('NFC'), 'utf8')
    .digest('hex');
}

// Pictographs and flag letters, then the joiners and selectors they leave behind.
const EMOJI = /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|\u{FE0F}|\u{200D}|\u{20E3}/gu;

/** The text without emoji, a character repeated three times or more kept once. */
export function substantiveText(text: string): string {
  if (typeof text !== 'string') return '';
  return sliceCodePoints(text, MAX_AI_TEXT_SCAN_CHARS)
    .normalize('NFC')
    .replace(EMOJI, ' ')
    .replace(/(.)\1{2,}/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

// Vietnamese letters with diacritics, and common words written without them.
const VI_LETTERS = /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/iu;
const VI_WORDS =
  /\b(?:khong|ko|rat|dung|may|pin|hang|tot|nhung|duoc|cung|minh|mua|giao|nhanh|dep|man hinh|sac|ok lam|chay|muot|nong|lag)\b/iu;
const EN_WORDS =
  /\b(?:the|and|is|it|very|good|great|battery|phone|screen|not|but|works|quality|fast|slow)\b/iu;

/** 'vi', 'en' or null, without a model call (D3). */
export function reviewLanguage(text: string): 'vi' | 'en' | null {
  if (typeof text !== 'string') return null;
  const safeText = sliceCodePoints(text, MAX_AI_TEXT_SCAN_CHARS);
  if (VI_LETTERS.test(safeText)) return 'vi';
  // Letters outside Latin (Chinese, Thai...): another language.
  if (/[^\p{Script=Latin}\p{N}\p{P}\p{S}\p{Z}\s]/u.test(safeText.replace(EMOJI, ''))) return null;
  if (VI_WORDS.test(safeText)) return 'vi';
  if (EN_WORDS.test(safeText)) return 'en';
  return null;
}

/** Whether a text is long enough and in a language the job reads (D3). */
export function textQualifies(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;
  const plain = substantiveText(text);
  const words = plain.split(' ').filter(w => /[\p{L}\p{N}]/u.test(w));
  return (
    [...plain].length >= REVIEW_AI_MIN_CHARS &&
    words.length >= REVIEW_AI_MIN_WORDS &&
    reviewLanguage(plain) !== null
  );
}

// One line of explanation per criterion, so the model knows what each key covers.
const CRITERION_HINTS: Readonly<Record<string, string>> = {
  performance: 'tốc độ, độ mượt, lag, giật, chơi game, đa nhiệm',
  camera: 'ảnh, video, chụp đêm, zoom, camera trước',
  battery: 'thời lượng pin, tốc độ sạc, hao pin, nóng khi sạc',
  display: 'độ sáng, màu, nhìn ngoài nắng, tần số quét, kích thước màn',
  design: 'ngoại hình, chất liệu, cầm nắm, trọng lượng, độ bền, chống nước',
  value: 'đáng tiền hay không so với giá',
  sound: 'loa, âm lượng, chất âm khi xem phim nghe nhạc',
  software: 'hệ điều hành, ứng dụng, bút, bàn phím rời, phụ kiện',
  keyboard: 'bàn phím, hành trình phím, đèn phím, touchpad',
  thermals: 'nóng, quạt, độ ồn khi tải nặng',
  health: 'đo nhịp tim, giấc ngủ, SpO2, bước chân, độ chính xác',
  apps: 'ứng dụng, thông báo, kết nối điện thoại, GPS, NFC',
  anc: 'chống ồn chủ động, chế độ xuyên âm',
  comfort: 'đeo lâu có đau không, vừa tai, chắc chắn',
  calls: 'micro, gọi điện, người nghe có rõ không',
  connectivity: 'cổng HDMI, eARC, USB, Wi-Fi, kết nối thiết bị ngoài',
  cooling: 'tốc độ làm lạnh, giữ nhiệt, bảo quản thực phẩm',
  energy_efficiency: 'tiêu thụ điện, tiết kiệm điện inverter, tiền điện',
  noise: 'độ ồn khi vận hành, độ rung, êm ái',
  durability: 'độ bền linh kiện, máy nén, bảo hành',
  features: 'chế độ thông minh, hẹn giờ, tự vệ sinh, cảm biến',
  capacity: 'dung tích sử dụng, bố trí ngăn kệ, sức chứa',
  wash_quality: 'hiệu quả giặt sạch, vắt khô, bảo vệ sợi vải',
  filtration: 'hiệu quả lọc bụi mịn PM2.5, khử mùi, màng HEPA',
  filter_cost: 'chi phí và chu kỳ thay lõi lọc, màng lọc',
  effectiveness: 'hiệu quả sử dụng, tác dụng thực tế, mức độ cải thiện',
  ingredients: 'bảng thành phần, hoạt chất, độ lành tính',
  tolerance: 'độ dung nạp, kích ứng, dị ứng, tác dụng phụ',
  packaging: 'bao bì sản phẩm, hộp, chai lọ, vòi xịt, tem niêm phong',
  skin_feel: 'kết cấu, độ thấm, bết dính, cảm giác trên da',
  safety: 'độ an toàn cho bé và mẹ, chất liệu không độc hại',
  quality: 'chất lượng hoàn thiện, chất liệu, độ bền sản phẩm',
  ease_of_use: 'tính tiện lợi, dễ sử dụng, dễ vệ sinh',
  food_quality: 'chất lượng món ăn, đồ uống, hương vị, độ tươi ngon',
  service_attitude: 'thái độ nhân viên, tốc độ và sự chu đáo khi phục vụ',
  hygiene: 'mức độ sạch sẽ, vệ sinh khu vực ăn uống và chế biến',
  ambiance: 'không gian, chỗ ngồi, ánh sáng, âm thanh, trang trí',
  room_quality: 'chất lượng phòng, giường nệm, nội thất, tiện nghi, cách âm',
  cleanliness: 'độ sạch sẽ phòng nghỉ, ga giường, nhà vệ sinh',
  location: 'vị trí, sự thuận tiện đi lại, gần trung tâm hay điểm tham quan',
  service: 'dịch vụ lễ tân, nhận trả phòng, tiện ích đi kèm',
  color: 'độ chính xác màu, độ phủ sRGB/DCI-P3, độ tương phản, màu lên đẹp hay nhợt',
  brightness: 'độ sáng nit, HDR, nhìn ngoài nắng, phản chiếu, chói',
  response_time: 'thời gian phản hồi ms, tần số quét Hz, bóng mờ, độ trễ đầu vào khi chơi game',
  gaming: 'chơi game console/PC, độ trễ đầu vào, 120Hz, VRR, HDMI 2.1',
  video: 'chất lượng quay video, 4K, lấy nét khi quay, chống rung, âm thanh khi quay',
  interest_rate: 'lãi suất tiết kiệm theo kỳ hạn, ưu đãi lãi suất, tiền lãi nhận được',
  rewards: 'hoàn tiền cashback, tích điểm, đổi quà, dặm bay khi chi tiêu thẻ',
  reliability: 'uptime, độ ổn định, ít mất mạng hay gián đoạn, bảo hành hậu mãi',
  service_quality: 'chất lượng dịch vụ, chuyên môn, hỗ trợ và xử lý yêu cầu',
  price: 'giá cả, chi phí, phí dịch vụ, độ minh bạch và đáng tiền',
  attitude: 'thái độ phục vụ, sự nhiệt tình, lịch sự và tận tâm của nhân viên',
  speed: 'tốc độ xử lý, băng thông, đúng hẹn, thời gian chờ',
  build_quality: 'chất lượng xây dựng, hoàn thiện, kết cấu, vật liệu, cách âm, chống thấm',
  legal_progress: 'tình trạng pháp lý, sổ hồng, tiến độ thi công và bàn giao đúng hẹn',
  amenities: 'tiện ích nội khu, công viên, hồ bơi, bãi xe, không gian sống',
  management_ops: 'vận hành tòa nhà, an ninh, PCCC, vệ sinh và mức độ hợp lý của phí quản lý',
  legal_track_record: 'uy tín pháp lý, lịch sử cấp sổ hồng đúng hạn của chủ đầu tư',
  delivery_timeliness: 'tiến độ thi công và bàn giao dự án đúng cam kết',
  handover_quality: 'chất lượng bàn giao thực tế so với hợp đồng và nhà mẫu',
  transparency: 'minh bạch hợp đồng, pháp lý, tiến độ thanh toán và thông tin bán hàng',
  after_sales: 'bảo hành, bảo trì và xử lý lỗi sau khi bàn giao nhà',
  structural_quality: 'chất lượng kết cấu móng, bê tông, chống thấm, chống nứt',
  schedule_adherence: 'tuân thủ tiến độ thi công từng giai đoạn theo hợp đồng',
  safety_compliance: 'an toàn lao động trên công trường, bảo vệ môi trường và PCCC',
  finishing_me: 'chất lượng hoàn thiện, sơn bả, ốp lát và hệ thống cơ điện M&E',
  warranty: 'trách nhiệm bảo hành kết cấu và khắc phục sự cố công trình',
  security_hygiene: 'an ninh bảo vệ, PCCC, kiểm soát ra vào và vệ sinh cảnh quan',
  response_attitude: 'thái độ và tốc độ tiếp nhận, xử lý phản ánh của cư dân',
  financial_transparency: 'minh bạch thu chi phí quản lý và quỹ bảo trì tòa nhà',
  maintenance: 'bảo trì thang máy, máy phát điện và hệ thống kỹ thuật chung',
  digital_experience: 'tốc độ app ngân hàng số, chuyển khoản 24/7, giao diện và độ ổn định',
  fees_transparency: 'biểu phí, phí duy trì tài khoản, phí chuyển khoản và điều khoản minh bạch',
  product_ecosystem: 'sự đa dạng thẻ tín dụng, gửi tiết kiệm, vay và ưu đãi liên kết',
  uptime_reliability: 'cam kết SLA, uptime thực tế, độ ổn định hạ tầng và trung tâm dữ liệu Tier-3',
  support_quality: 'hỗ trợ kỹ thuật 24/7 qua ticket, hotline, livechat và tốc độ xử lý sự cố',
  pricing_value: 'giá cước vCPU/RAM/SSD, khuyến mãi ban đầu và mức độ minh bạch khi gia hạn',
  security_features:
    'chống DDoS, sao lưu snapshot định kỳ, tường lửa, chứng chỉ TLS và hỗ trợ IPv6',
  network_speed: 'tốc độ tải xuống/tải lên, độ trễ ping và chất lượng đường truyền thực tế',
  coverage_infrastructure:
    'phạm vi phủ sóng 4G/5G, hạ tầng cáp quang quốc gia và tuyến cáp biển quốc tế',
  customer_service: 'quy trình lắp đặt, bảo trì đường truyền, tổng đài và thái độ kỹ thuật viên',
  pricing_transparency: 'giá gói cước hàng tháng, điều khoản cam kết hợp đồng và phụ phí ẩn',
  equipment_ecosystem:
    'chất lượng modem/router Wi-Fi 6, mesh, truyền hình IPTV, eSIM và ứng dụng quản lý',
};

/**
 * Hints that replace the shared ones for a category whose criterion means something
 * else there: a dental clinic's hygiene is sterilisation, not a kitchen (DOS/Rate#1937).
 */
const CATEGORY_CRITERION_HINTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'dental-clinics': {
    service_quality:
      'tay nghề bác sĩ, kết quả điều trị, tư vấn phác đồ (niềng, trám, nhổ, cạo vôi, implant)',
    hygiene: 'vô trùng dụng cụ, khử khuẩn, sạch sẽ phòng khám và ghế nha',
    service_attitude: 'thái độ bác sĩ, phụ tá và lễ tân, giải thích rõ ràng, nhẹ nhàng',
    speed: 'đặt lịch hẹn, thời gian chờ khám, đúng giờ hay chờ lâu',
    price: 'chi phí điều trị, báo giá minh bạch, chi phí phát sinh',
    location: 'vị trí phòng khám, chỗ gửi xe, sự thuận tiện đi lại',
  },
  'gyms-fitness': {
    quality: 'máy tập, thiết bị, lớp tập nhóm, bảo trì máy móc',
    hygiene: 'vệ sinh máy tập, phòng tắm, phòng thay đồ, mùi',
    service_attitude: 'huấn luyện viên (PT), nhân viên, tư vấn, ép mua gói',
    ambiance: 'không gian phòng tập, độ đông đúc giờ cao điểm, điều hòa, thoáng khí',
    location: 'vị trí phòng tập, chỗ gửi xe, sự thuận tiện đi lại',
    value: 'giá gói tập, phí PT, minh bạch hợp đồng và hủy gói, đáng tiền so với chất lượng',
  },
  'spas-aesthetics': {
    service_quality:
      'hiệu quả liệu trình, tay nghề kỹ thuật viên và bác sĩ da liễu, kết quả sau làm',
    hygiene: 'vô trùng dụng cụ, khăn ga sạch sẽ, an toàn da liễu, phòng trị liệu',
    service_attitude: 'thái độ tư vấn, mức độ tận tâm, có chèo kéo hay ép mua gói liệu trình không',
    speed: 'đúng giờ hẹn, thời gian chờ đợi, làm đủ thời lượng không làm vội',
    price: 'bảng giá công khai, chi phí minh bạch, không phát sinh phụ phí',
    ambiance: 'không gian thư giãn, mùi tinh dầu, ánh sáng, độ riêng tư và yên tĩnh',
  },
  'english-centers': {
    service_quality: 'chất lượng giảng dạy, lộ trình học, phương pháp truyền đạt dễ hiểu',
    effectiveness: 'mức độ tiến bộ phát âm, giao tiếp, phản xạ và điểm đầu ra IELTS/TOEIC',
    service_attitude: 'thái độ giáo viên bản ngữ, giáo viên Việt Nam, trợ giảng và bộ phận học vụ',
    quality: 'giáo trình, tài liệu học, sĩ số lớp, phòng học và trang thiết bị cơ sở vật chất',
    location: 'vị trí cơ sở, bãi gửi xe, lịch học và độ linh hoạt ca học',
    value: 'học phí có xứng đáng với chất lượng giảng dạy và cam kết đầu ra không',
  },
  'air-conditioners': {
    ease_of_use: 'lắp đặt, điều khiển remote, kết nối app, vệ sinh lưới lọc',
    features: 'đảo gió, khử ẩm, hẹn giờ, chế độ ngủ, tự vệ sinh dàn lạnh',
  },
  refrigerators: {
    ease_of_use: 'dễ vệ sinh, bảng điều khiển, lấy nước ngoài, làm đá tự động',
  },
  'washing-machines': {
    ease_of_use: 'dễ chọn chế độ giặt, bảng điều khiển, nạp đồ, lấy quần áo',
    durability: 'độ bền lồng giặt và động cơ, bảo vệ sợi vải không xù hay rách',
  },
  restaurants: {
    price: 'giá món ăn, đồ uống, phụ thu, có tương xứng với chất lượng và khẩu phần không',
  },
  cafes: {
    ambiance: 'không gian, Wi-Fi, ổ cắm điện, chỗ ngồi làm việc hay trò chuyện, độ yên tĩnh',
    location: 'vị trí quán, chỗ gửi xe, sự thuận tiện đi lại',
    price: 'giá đồ uống, bánh, có hợp lý với chất lượng và không gian ngồi không',
  },
  'bank-savings': {
    price: 'biểu phí gửi rút, điều kiện tất toán trước hạn, phí ẩn',
    service_quality: 'chăm sóc khách hàng, hỗ trợ tại quầy và tổng đài',
  },
  'internet-telecom': {
    speed: 'tốc độ tải lên/xuống, băng thông, độ trễ ping khi dùng thực tế',
    price: 'giá cước, minh bạch hóa đơn, phí hòa mạng và gia hạn',
    service_quality: 'hỗ trợ kỹ thuật, xử lý sự cố và chăm sóc khách hàng',
  },
  'credit-cards': {
    price: 'phí thường niên, lãi suất, phí chuyển đổi ngoại tệ và điều kiện miễn phí',
    service_quality: 'hỗ trợ khách hàng, xử lý khiếu nại và tra soát giao dịch',
  },
  'vps-hosting': {
    price: 'giá cước, chi phí gia hạn, minh bạch cấu hình và tài nguyên',
    service_quality: 'hỗ trợ kỹ thuật qua ticket/chat, tốc độ phản hồi khi gặp sự cố',
  },
  hotels: {
    service: 'nhân viên lễ tân, phục vụ phòng, check-in và check-out',
    features: 'tiện ích hồ bơi, phòng gym, ăn sáng, Wi-Fi miễn phí',
  },
  homestays: {
    room_quality: 'chất lượng phòng, giường nệm, nội thất, cách âm và đúng như ảnh mô tả',
    service: 'giao tiếp của chủ nhà, hướng dẫn check-in, hỗ trợ trong lúc lưu trú',
  },
  supplements: {
    safety: 'độ tinh khiết, chứng nhận kiểm định, chính hãng, không tạp chất hay kim loại nặng',
  },
  cosmetics: {
    tolerance: 'độ dịu nhẹ, không gây kích ứng, không nổi mụn hay cay mắt',
    packaging: 'bao bì kín khí, vòi bơm, độ tiện và bảo quản hoạt chất',
  },
  'mother-baby': {
    comfort: 'độ êm ái, thoáng khí, mềm mại và thoải mái cho bé khi dùng',
  },
  smartphones: {
    software: 'giao diện, cập nhật phần mềm lâu dài, ứng dụng hệ thống, quảng cáo trong máy',
  },
  laptops: {
    connectivity: 'cổng USB-C/Thunderbolt, HDMI, khe thẻ nhớ, Wi-Fi, Bluetooth',
  },
  earbuds: {
    connectivity: 'kết nối Bluetooth ổn định, đa điểm, độ trễ, ứng dụng đi kèm, điều khiển cảm ứng',
  },
  tablets: {
    camera: 'camera trước sau và chất lượng loa ngoài',
  },
  tvs: {
    display: 'độ sáng, tương phản, màu sắc, góc nhìn, xử lý chuyển động, phản chiếu',
    software: 'hệ điều hành Smart TV, giao diện, ứng dụng, điều khiển từ xa, giọng nói',
  },
  monitors: {
    display: 'tấm nền IPS/VA/OLED, độ phủ màu sRGB/DCI-P3, độ sáng, tương phản, hở sáng, điểm chết',
    performance: 'tần số quét Hz, tốc độ phản hồi ms, bóng mờ ghosting, xé hình FreeSync/G-Sync',
    connectivity: 'cổng HDMI, DisplayPort, USB-C Power Delivery, hub USB, jack tai nghe',
    design: 'chân đế nâng hạ xoay dọc công thái học, ngàm VESA, viền màn hình, độ hoàn thiện',
    value: 'đáng tiền hay không so với tầm giá và bảo hành',
  },
  cameras: {
    camera:
      'chất lượng ảnh, cảm biến, chụp thiếu sáng, dải tương phản, màu ảnh, quay video 4K, chống rung',
    performance:
      'tốc độ lấy nét autofocus, bắt nét chủ thể, chụp liên tiếp, độ ổn định nhiệt khi quay',
    design:
      'báng cầm, trọng lượng, hoàn thiện thân máy, kính ngắm EVF, màn hình xoay lật, chống thời tiết',
    battery: 'thời lượng pin chụp và quay thực tế, sạc USB-C',
    value: 'đáng tiền hay không so với tầm giá và hệ sinh thái ống kính',
  },
  chains: {
    consistency: 'độ đồng đều chất lượng sản phẩm, dịch vụ và không gian giữa các chi nhánh',
    quality: 'chất lượng cốt lõi của sản phẩm hoặc dịch vụ trên toàn hệ thống chuỗi',
    service_attitude:
      'thái độ nhân viên, quy chuẩn phục vụ và chính sách chăm sóc khách hàng chung',
    value: 'mức giá và quyền lợi hội viên có xứng đáng với chất lượng thương hiệu không',
    convenience: 'độ phủ chi nhánh nhiều quận tỉnh, giờ mở cửa và sự thuận tiện sử dụng',
  },
  banks: {
    safety: 'độ an toàn vốn, uy tín thương hiệu ngân hàng, bảo mật tài khoản, sinh trắc học và OTP',
    digital_experience:
      'tốc độ app ngân hàng số, chuyển khoản 24/7, giao diện và độ ổn định khi bảo trì',
    fees_transparency:
      'biểu phí tài khoản, phí chuyển khoản, phí thường niên và độ rõ ràng điều khoản',
    service_quality: 'chất lượng phục vụ tại quầy giao dịch, tổng đài CSKH và giải quyết tra soát',
    product_ecosystem: 'sự đa dạng thẻ tín dụng, gửi tiết kiệm, vay và ưu đãi hoàn tiền liên kết',
  },
  'bank-branches': {
    service_quality:
      'thái độ giao dịch viên, chuyên môn tư vấn, giải quyết hồ sơ và hỗ trợ khách hàng tại quầy',
    speed: 'tốc độ lấy số, thời gian chờ tại quầy, tốc độ xử lý giao dịch và mở tài khoản',
    convenience: 'giờ mở cửa, hoạt động máy ATM/CDM 24/7, đặt lịch trước và quy trình gọn nhẹ',
    location: 'vị trí chi nhánh, đường dễ tìm, bãi giữ xe máy và chỗ đậu ô tô',
    transparency:
      'công khai biểu phí tại quầy, giải thích rõ lãi suất, điều khoản và không chèo kéo',
  },
  'hosting-providers': {
    uptime_reliability:
      'tỷ lệ uptime thực tế, cam kết SLA bồi thường, mức độ ổn định ít downtime và chuẩn datacenter',
    performance: 'tốc độ CPU, ổ cứng NVMe, TTFB, băng thông trong nước và quốc tế của các gói',
    support_quality:
      'phản hồi hỗ trợ kỹ thuật 24/7 qua ticket/hotline/livechat và chuyên môn xử lý',
    pricing_value: 'giá trên từng đơn vị tài nguyên vCPU/RAM, ưu đãi và minh bạch chi phí gia hạn',
    security_features: 'bảo vệ chống DDoS, chính sách backup tự động, IPv6 và chứng chỉ bảo mật',
  },
  'telecom-providers': {
    network_speed:
      'tốc độ download/upload và độ trễ latency đo kiểm thực tế trên cáp quang cố định và di động',
    coverage_infrastructure:
      'vùng phủ sóng 4G/5G, hạ tầng cáp quang và độ ổn định khi đứt cáp quang biển',
    customer_service: 'thời gian lắp đặt mới, bảo trì sửa chữa sự cố mạng và hỗ trợ tổng đài CSKH',
    pricing_transparency:
      'minh bạch giá cước hàng tháng, hợp đồng cam kết thời hạn, phí lắp đặt và thiết bị',
    equipment_ecosystem:
      'chất lượng modem/router Wi-Fi 6/Mesh đi kèm, gói combo truyền hình, eSIM và app nhà mạng',
  },
  'hospitals-clinics': {
    service_quality:
      'chuyên môn bác sĩ, độ chính xác khi chẩn đoán, hiệu quả khám chữa bệnh và tư vấn điều trị',
    hygiene: 'độ sạch sẽ, vô trùng phòng khám/phòng bệnh, máy móc xét nghiệm và cơ sở vật chất',
    speed:
      'thời gian chờ lấy số, đặt lịch khám, thủ tục tiếp nhận và tốc độ trả kết quả xét nghiệm',
    service_attitude: 'thái độ điều dưỡng, y tá, lễ tân, hướng dẫn người bệnh và chăm sóc hậu khám',
    transparency:
      'minh bạch viện phí, bảng giá dịch vụ, áp dụng BHYT và không phát sinh chi phí ẩn',
  },
  schools: {
    service_quality:
      'chất lượng giảng dạy, trình độ chuyên môn, sự tận tâm và phương pháp sư phạm của giáo viên',
    quality: 'cơ sở vật chất, phòng học, sân chơi, thư viện, bữa ăn bán trú và môi trường học tập',
    service_attitude:
      'cách quản trị của nhà trường, giao tiếp với phụ huynh và sự đồng hành cùng học sinh',
    effectiveness:
      'chương trình học, lộ trình phát triển kỹ năng, chất lượng ngoại ngữ và kết quả đầu ra',
    value:
      'mức học phí, minh bạch phụ phí, chính sách học bổng và giá trị nhận được so với chi phí',
  },
};

const CRITERION_HINT_MAP: ReadonlyMap<string, string> = toLookupMap(CRITERION_HINTS);
const CATEGORY_CRITERION_HINT_MAP: ReadonlyMap<string, ReadonlyMap<string, string>> = (() => {
  const map = new Map<string, ReadonlyMap<string, string>>();
  for (const cat of Object.keys(CATEGORY_CRITERION_HINTS)) {
    if (
      !isUnsafeObjectKey(cat) &&
      Object.prototype.hasOwnProperty.call(CATEGORY_CRITERION_HINTS, cat)
    ) {
      map.set(cat, toLookupMap(CATEGORY_CRITERION_HINTS[cat]!));
    }
  }
  return map;
})();

function criterionHint(categorySlug: string, key: string): string | undefined {
  if (isUnsafeObjectKey(key)) return undefined;
  if (!isUnsafeObjectKey(categorySlug)) {
    const own = Map.prototype.get.call(CATEGORY_CRITERION_HINT_MAP, categorySlug) as
      ReadonlyMap<string, string> | undefined;
    if (own) {
      const catHint = Map.prototype.get.call(own, key) as string | undefined;
      if (catHint !== undefined) return catHint;
    }
  }
  return Map.prototype.get.call(CRITERION_HINT_MAP, key) as string | undefined;
}

const PLACE_CATEGORY_SLUGS = new Set([
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'real-estate-projects',
  'bank-branches',
  'hospitals-clinics',
  'schools',
]);
const SERVICE_CATEGORY_SLUGS = new Set([
  'services',
  'bank-savings',
  'internet-telecom',
  'credit-cards',
  'vps-hosting',
]);
const ORGANIZATION_CATEGORY_SLUGS = new Set([
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'hosting-providers',
  'telecom-providers',
]);
const E3_RETAIL_CATEGORY_SLUGS = new Set(['supplements', 'cosmetics', 'mother-baby']);

/**
 * Per-category place examples so every example only uses valid criterion keys
 * for its own category.
 */
const PLACE_EXAMPLES_BY_CATEGORY: Readonly<Record<string, string>> = {
  restaurants: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "món phở đậm đà, nước dùng ngọt thanh, nhưng quán hơi chật và nhân viên lên món chậm"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "food_quality", "body": "Món ăn đậm đà, nước dùng ngon", "evidence": "món phở đậm đà, nước dùng ngọt thanh"},
  {"kind": "con", "criterion_key": "ambiance", "body": "Không gian quán hơi chật", "evidence": "quán hơi chật"},
  {"kind": "con", "criterion_key": "service_attitude", "body": "Nhân viên lên món chậm", "evidence": "nhân viên lên món chậm"}]}
Review ref 2: "sẽ quay lại ủng hộ quán dài dài nha mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "khu bếp và bàn ăn lau dọn sạch sẽ, giá món hợp lý so với khẩu phần nhưng cuối tuần chờ lên đồ lâu"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "hygiene", "body": "Bàn ăn và khu bếp sạch sẽ", "evidence": "khu bếp và bàn ăn lau dọn sạch sẽ"},
  {"kind": "pro", "criterion_key": "price", "body": "Giá món hợp lý với khẩu phần", "evidence": "giá món hợp lý so với khẩu phần"},
  {"kind": "con", "criterion_key": "service_attitude", "body": "Cuối tuần phục vụ hơi chậm", "evidence": "cuối tuần chờ lên đồ lâu"}]}`,
  cafes: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "cà phê pha vừa vị, bánh ngọt tươi, không gian yên tĩnh có nhiều ổ cắm ngồi làm việc nhưng giá hơi cao"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "food_quality", "body": "Cà phê vừa vị, bánh tươi ngon", "evidence": "cà phê pha vừa vị, bánh ngọt tươi"},
  {"kind": "pro", "criterion_key": "ambiance", "body": "Không gian yên tĩnh, nhiều ổ cắm", "evidence": "không gian yên tĩnh có nhiều ổ cắm ngồi làm việc"},
  {"kind": "con", "criterion_key": "price", "body": "Giá đồ uống hơi cao", "evidence": "giá hơi cao"}]}
Review ref 2: "sẽ quay lại ủng hộ quán dài dài nha mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "quán ngay góc đường dễ tìm, nhân viên pha chế lịch sự nhưng khu vực vệ sinh chưa được lau thường xuyên"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "location", "body": "Vị trí góc đường dễ tìm", "evidence": "quán ngay góc đường dễ tìm"},
  {"kind": "pro", "criterion_key": "service_attitude", "body": "Nhân viên lịch sự", "evidence": "nhân viên pha chế lịch sự"},
  {"kind": "con", "criterion_key": "hygiene", "body": "Khu vệ sinh chưa thật sạch", "evidence": "khu vực vệ sinh chưa được lau thường xuyên"}]}`,
  hotels: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "phòng sạch sẽ, gần trung tâm tiện đi lại, nhưng cách âm hơi kém nên tối nghe tiếng xe"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "cleanliness", "body": "Phòng nghỉ sạch sẽ", "evidence": "phòng sạch sẽ"},
  {"kind": "pro", "criterion_key": "location", "body": "Vị trí gần trung tâm, tiện đi lại", "evidence": "gần trung tâm tiện đi lại"},
  {"kind": "con", "criterion_key": "room_quality", "body": "Phòng cách âm chưa tốt", "evidence": "cách âm hơi kém"}]}
Review ref 2: "sẽ quay lại ủng hộ khách sạn dài dài nha mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "lễ tân check-in nhanh, hồ bơi sạch và giá phòng đáng tiền nhưng wifi buổi tối hơi chập chờn"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "service", "body": "Lễ tân check-in nhanh gọn", "evidence": "lễ tân check-in nhanh"},
  {"kind": "pro", "criterion_key": "value", "body": "Giá phòng đáng tiền", "evidence": "giá phòng đáng tiền"},
  {"kind": "con", "criterion_key": "features", "body": "Wi-Fi buổi tối hơi chập chờn", "evidence": "wifi buổi tối hơi chập chờn"}]}`,
  homestays: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "phòng sạch sẽ, nội thất ấm cúng đúng như ảnh, gần trung tâm tiện đi lại nhưng cách âm hơi kém"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "cleanliness", "body": "Phòng nghỉ sạch sẽ", "evidence": "phòng sạch sẽ"},
  {"kind": "pro", "criterion_key": "room_quality", "body": "Nội thất đẹp đúng như ảnh", "evidence": "nội thất ấm cúng đúng như ảnh"},
  {"kind": "pro", "criterion_key": "location", "body": "Vị trí gần trung tâm, tiện đi lại", "evidence": "gần trung tâm tiện đi lại"},
  {"kind": "con", "criterion_key": "room_quality", "body": "Phòng cách âm chưa tốt", "evidence": "cách âm hơi kém"}]}
Review ref 2: "sẽ quay lại ủng hộ homestay dài dài nha mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "chủ nhà hướng dẫn nhận phòng tận tình, giá thuê hợp lý nhưng hẻm vào buổi tối hơi tối"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "service", "body": "Chủ nhà hỗ trợ check-in tận tình", "evidence": "chủ nhà hướng dẫn nhận phòng tận tình"},
  {"kind": "pro", "criterion_key": "value", "body": "Giá thuê hợp lý", "evidence": "giá thuê hợp lý"},
  {"kind": "con", "criterion_key": "location", "body": "Hẻm vào buổi tối hơi thiếu sáng", "evidence": "hẻm vào buổi tối hơi tối"}]}`,
  'real-estate-projects': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "vị trí kết nối metro thuận tiện, công viên nội khu rộng mát nhưng cách âm giữa các căn hộ hơi kém"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "location", "body": "Vị trí thuận tiện kết nối giao thông", "evidence": "vị trí kết nối metro thuận tiện"},
  {"kind": "pro", "criterion_key": "amenities", "body": "Công viên nội khu rộng thoáng", "evidence": "công viên nội khu rộng mát"},
  {"kind": "con", "criterion_key": "build_quality", "body": "Cách âm căn hộ chưa tốt", "evidence": "cách âm giữa các căn hộ hơi kém"}]}
Review ref 2: "dự án rất đẹp, sẽ giới thiệu cho bạn bè quan tâm nha"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "pháp lý rõ ràng đã có sổ hồng, ban quản lý giữ an ninh tốt nhưng phí quản lý hơi cao so với mặt bằng"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "legal_progress", "body": "Pháp lý rõ ràng, đã có sổ hồng", "evidence": "pháp lý rõ ràng đã có sổ hồng"},
  {"kind": "pro", "criterion_key": "management_ops", "body": "Vận hành an ninh tốt", "evidence": "ban quản lý giữ an ninh tốt"},
  {"kind": "con", "criterion_key": "value", "body": "Mức giá và phí còn hơi cao", "evidence": "phí quản lý hơi cao so với mặt bằng"}]}`,
  'dental-clinics': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "bác sĩ làm nhẹ tay, giải thích kỹ từng bước, dụng cụ được tiệt trùng trước mặt, nhưng chi phí phát sinh thêm so với báo giá ban đầu"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "service_attitude", "body": "Bác sĩ nhẹ tay, giải thích kỹ", "evidence": "bác sĩ làm nhẹ tay, giải thích kỹ từng bước"},
  {"kind": "pro", "criterion_key": "hygiene", "body": "Dụng cụ được tiệt trùng cẩn thận", "evidence": "dụng cụ được tiệt trùng trước mặt"},
  {"kind": "con", "criterion_key": "price", "body": "Chi phí phát sinh so với báo giá", "evidence": "chi phí phát sinh thêm so với báo giá ban đầu"}]}
Review ref 2: "sẽ giới thiệu bạn bè tới phòng khám nha mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "bác sĩ trám răng chắc tay, không đau, phòng khám ngay mặt tiền dễ tìm nhưng chỗ gửi xe hơi nhỏ"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "service_quality", "body": "Trám răng chắc tay, không đau", "evidence": "trám răng chắc tay, không đau"},
  {"kind": "pro", "criterion_key": "location", "body": "Phòng khám mặt tiền dễ tìm", "evidence": "phòng khám ngay mặt tiền dễ tìm"},
  {"kind": "con", "criterion_key": "location", "body": "Chỗ gửi xe hơi nhỏ", "evidence": "chỗ gửi xe hơi nhỏ"}]}`,
  'gyms-fitness': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "phòng tập rộng, máy móc mới, huấn luyện viên hướng dẫn nhiệt tình, nhưng phòng tắm hơi bẩn và giờ cao điểm phải chờ máy"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "quality", "body": "Phòng tập rộng, máy tập mới", "evidence": "phòng tập rộng, máy móc mới"},
  {"kind": "pro", "criterion_key": "service_attitude", "body": "Huấn luyện viên hướng dẫn nhiệt tình", "evidence": "huấn luyện viên hướng dẫn nhiệt tình"},
  {"kind": "con", "criterion_key": "hygiene", "body": "Phòng tắm chưa sạch", "evidence": "phòng tắm hơi bẩn"},
  {"kind": "con", "criterion_key": "quality", "body": "Giờ cao điểm phải chờ máy tập", "evidence": "giờ cao điểm phải chờ máy"}]}
Review ref 2: "sẽ giới thiệu bạn bè tới tập nha mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "gói tập giá hợp lý so với thiết bị, gần nhà tiện đi làm về nhưng không có chỗ đậu xe hơi"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "value", "body": "Gói tập đáng tiền so với thiết bị", "evidence": "gói tập giá hợp lý so với thiết bị"},
  {"kind": "pro", "criterion_key": "location", "body": "Vị trí gần nhà, tiện đi lại", "evidence": "gần nhà tiện đi làm về"},
  {"kind": "con", "criterion_key": "location", "body": "Không có chỗ đậu xe hơi", "evidence": "không có chỗ đậu xe hơi"}]}`,
  'spas-aesthetics': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "kỹ thuật viên tay nghề tốt, làm da sạch mụn hẳn, phòng riêng tư thơm mùi tinh dầu, nhưng cuối buổi tư vấn chèo kéo mua thêm gói liệu trình"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "service_quality", "body": "Tay nghề tốt, làm da sạch mụn rõ", "evidence": "kỹ thuật viên tay nghề tốt, làm da sạch mụn hẳn"},
  {"kind": "pro", "criterion_key": "ambiance", "body": "Phòng riêng tư, thơm mùi tinh dầu", "evidence": "phòng riêng tư thơm mùi tinh dầu"},
  {"kind": "con", "criterion_key": "service_attitude", "body": "Cuối buổi chèo kéo mua thêm gói", "evidence": "tư vấn chèo kéo mua thêm gói liệu trình"}]}
Review ref 2: "sẽ giới thiệu bạn bè tới spa nha mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "dụng cụ vô trùng sạch sẽ, bảng giá công khai rõ ràng không phát sinh, nhưng cuối tuần hơi đông phải chờ lâu"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "hygiene", "body": "Dụng cụ vô trùng sạch sẽ", "evidence": "dụng cụ vô trùng sạch sẽ"},
  {"kind": "pro", "criterion_key": "price", "body": "Bảng giá rõ ràng, không phát sinh", "evidence": "bảng giá công khai rõ ràng không phát sinh"},
  {"kind": "con", "criterion_key": "service_attitude", "body": "Cuối tuần đông, phải chờ lâu", "evidence": "cuối tuần hơi đông phải chờ lâu"}]}`,
  'english-centers': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "giảng dạy dễ hiểu, sau 3 tháng phát âm tiến bộ rõ, giáo viên bản ngữ nhiệt tình sửa lỗi, nhưng học phí hơi cao so với mặt bằng"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "service_quality", "body": "Giảng dạy dễ hiểu, phát âm tiến bộ rõ", "evidence": "giảng dạy dễ hiểu, sau 3 tháng phát âm tiến bộ rõ"},
  {"kind": "pro", "criterion_key": "service_attitude", "body": "Giáo viên bản ngữ nhiệt tình sửa lỗi", "evidence": "giáo viên bản ngữ nhiệt tình sửa lỗi"},
  {"kind": "con", "criterion_key": "value", "body": "Học phí hơi cao so với mặt bằng", "evidence": "học phí hơi cao so với mặt bằng"}]}
Review ref 2: "sẽ giới thiệu bạn bè qua trung tâm học nha mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "giáo trình bài bản, phòng học rộng và mát, lịch học buổi tối linh hoạt nhưng bãi giữ xe hơi chật"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "quality", "body": "Giáo trình bài bản, phòng học rộng mát", "evidence": "giáo trình bài bản, phòng học rộng và mát"},
  {"kind": "pro", "criterion_key": "location", "body": "Lịch học buổi tối linh hoạt", "evidence": "lịch học buổi tối linh hoạt"},
  {"kind": "con", "criterion_key": "location", "body": "Bãi giữ xe hơi chật", "evidence": "bãi giữ xe hơi chật"}]}`,
  'bank-branches': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "giao dịch viên tư vấn tận tình, có máy ATM 24/7 và CDM nộp tiền nhanh nhưng giờ cao điểm chờ số hơi lâu"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "service_quality", "body": "Giao dịch viên tư vấn tận tình", "evidence": "giao dịch viên tư vấn tận tình"},
  {"kind": "pro", "criterion_key": "convenience", "body": "Có ATM 24/7 và CDM nộp tiền nhanh", "evidence": "có máy ATM 24/7 và CDM nộp tiền nhanh"},
  {"kind": "con", "criterion_key": "speed", "body": "Giờ cao điểm chờ số hơi lâu", "evidence": "giờ cao điểm chờ số hơi lâu"}]}
Review ref 2: "mình mới ghé chi nhánh ngân hàng này hôm qua nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "chi nhánh ngay mặt tiền dễ tìm, giải thích biểu phí và lãi suất rõ ràng nhưng chỗ gửi xe máy hơi hẹp"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "location", "body": "Chi nhánh mặt tiền dễ tìm", "evidence": "chi nhánh ngay mặt tiền dễ tìm"},
  {"kind": "pro", "criterion_key": "transparency", "body": "Giải thích biểu phí, lãi suất rõ ràng", "evidence": "giải thích biểu phí và lãi suất rõ ràng"},
  {"kind": "con", "criterion_key": "location", "body": "Chỗ gửi xe máy hơi hẹp", "evidence": "chỗ gửi xe máy hơi hẹp"}]}`,
  'hospitals-clinics': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "bác sĩ khám kỹ, giải thích bệnh rõ ràng, phòng khám sạch sẽ nhưng sáng thứ hai xếp hàng lấy số chờ hơi lâu"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "service_quality", "body": "Bác sĩ khám kỹ, giải thích bệnh rõ ràng", "evidence": "bác sĩ khám kỹ, giải thích bệnh rõ ràng"},
  {"kind": "pro", "criterion_key": "hygiene", "body": "Phòng khám sạch sẽ", "evidence": "phòng khám sạch sẽ"},
  {"kind": "con", "criterion_key": "speed", "body": "Sáng thứ hai xếp hàng lấy số chờ lâu", "evidence": "sáng thứ hai xếp hàng lấy số chờ hơi lâu"}]}
Review ref 2: "hôm nay mình đi khám sức khỏe ở bệnh viện này nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "điều dưỡng hỗ trợ nhiệt tình, báo giá viện phí và BHYT minh bạch trước khi làm xét nghiệm"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "service_attitude", "body": "Điều dưỡng hỗ trợ nhiệt tình", "evidence": "điều dưỡng hỗ trợ nhiệt tình"},
  {"kind": "pro", "criterion_key": "transparency", "body": "Báo giá viện phí và BHYT minh bạch", "evidence": "báo giá viện phí và BHYT minh bạch"}]}`,
  schools: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "giáo viên tận tâm, cơ sở vật chất phòng học mới và sạch nhưng học phí tăng hơi nhanh mỗi năm"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "service_quality", "body": "Giáo viên tận tâm với học sinh", "evidence": "giáo viên tận tâm"},
  {"kind": "pro", "criterion_key": "quality", "body": "Cơ sở vật chất phòng học mới và sạch", "evidence": "cơ sở vật chất phòng học mới và sạch"},
  {"kind": "con", "criterion_key": "value", "body": "Học phí tăng hơi nhanh mỗi năm", "evidence": "học phí tăng hơi nhanh mỗi năm"}]}
Review ref 2: "con mình đang học ở trường này năm nay nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "chương trình học song ngữ giúp bé tiến bộ rõ rệt, nhà trường trao đổi rất sát với phụ huynh"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "effectiveness", "body": "Chương trình song ngữ giúp học sinh tiến bộ rõ", "evidence": "chương trình học song ngữ giúp bé tiến bộ rõ rệt"},
  {"kind": "pro", "criterion_key": "service_attitude", "body": "Nhà trường trao đổi sát với phụ huynh", "evidence": "nhà trường trao đổi rất sát với phụ huynh"}]}`,
};

const EXAMPLES = `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "pin xài cả ngày vẫn còn 30%, mà ra nắng hơi khó nhìn. shop giao nhanh"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "battery", "body": "Pin dùng hết ngày vẫn còn dư", "evidence": "pin xài cả ngày vẫn còn 30%"},
  {"kind": "con", "criterion_key": "display", "body": "Màn hình hơi khó nhìn ngoài nắng", "evidence": "ra nắng hơi khó nhìn"}]}
(Không lấy "shop giao nhanh": đó là chuyện của người bán.)
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "máy chạy mượt, chơi liên quân không giật, nhưng sạc lâu quá, gần 2 tiếng mới đầy"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "performance", "body": "Chơi game mượt, không giật", "evidence": "chơi liên quân không giật"},
  {"kind": "con", "criterion_key": "battery", "body": "Sạc đầy mất gần 2 tiếng", "evidence": "sạc lâu quá, gần 2 tiếng mới đầy"}]}
Review ref 4: "good phone for the price, camera is decent but the speaker is quiet"
Kết quả: {"ref": 4, "points": [
  {"kind": "pro", "criterion_key": "value", "body": "Đáng tiền so với giá", "evidence": "good phone for the price"},
  {"kind": "pro", "criterion_key": "camera", "body": "Camera ở mức khá", "evidence": "camera is decent"},
  {"kind": "con", "criterion_key": null, "body": "Loa nhỏ", "evidence": "the speaker is quiet"}]}`;

const MONITOR_EXAMPLES = `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "màu sắc chuẩn sRGB để chỉnh ảnh ổn, mà ngồi gần nắng hơi chói khó nhìn. shop đóng gói kỹ"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "color", "body": "Màu sắc chuẩn sRGB, chỉnh ảnh ổn", "evidence": "màu sắc chuẩn sRGB để chỉnh ảnh ổn"},
  {"kind": "con", "criterion_key": "brightness", "body": "Hơi chói khi dùng gần nắng", "evidence": "ngồi gần nắng hơi chói khó nhìn"}]}
(Không lấy "shop đóng gói kỹ": đó là chuyện của người bán.)
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "chơi game 144Hz mượt không bóng mờ, nhưng thiếu cổng USB-C truyền hình ảnh"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "response_time", "body": "Chơi game 144Hz mượt, không bóng mờ", "evidence": "chơi game 144Hz mượt không bóng mờ"},
  {"kind": "con", "criterion_key": "connectivity", "body": "Thiếu cổng USB-C xuất hình", "evidence": "thiếu cổng USB-C truyền hình ảnh"}]}
Review ref 4: "good monitor for the price, sharp colors but the stand feels wobbly"
Kết quả: {"ref": 4, "points": [
  {"kind": "pro", "criterion_key": "value", "body": "Đáng tiền so với giá", "evidence": "good monitor for the price"},
  {"kind": "pro", "criterion_key": "color", "body": "Màu sắc sắc nét", "evidence": "sharp colors"},
  {"kind": "con", "criterion_key": "design", "body": "Chân đế hơi lung lay", "evidence": "the stand feels wobbly"}]}`;

const PRODUCT_EXAMPLES_BY_CATEGORY: Readonly<Record<string, string>> = {
  monitors: MONITOR_EXAMPLES,
  tablets: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "màn hình sáng nét để đọc tài liệu rất thích, pin dùng cả ngày vẫn còn nhưng camera sau chỉ ở mức đủ dùng"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "display", "body": "Màn hình sáng nét, đọc tài liệu thích", "evidence": "màn hình sáng nét để đọc tài liệu rất thích"},
  {"kind": "pro", "criterion_key": "battery", "body": "Pin dùng thoải mái cả ngày", "evidence": "pin dùng cả ngày vẫn còn"},
  {"kind": "con", "criterion_key": "camera", "body": "Camera sau chỉ ở mức cơ bản", "evidence": "camera sau chỉ ở mức đủ dùng"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "máy chạy đa nhiệm mượt, hỗ trợ bút ghi chú nhạy và rất đáng tiền trong tầm giá"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "performance", "body": "Chạy đa nhiệm mượt mà", "evidence": "máy chạy đa nhiệm mượt"},
  {"kind": "pro", "criterion_key": "software", "body": "Hỗ trợ bút ghi chú nhạy", "evidence": "hỗ trợ bút ghi chú nhạy"},
  {"kind": "pro", "criterion_key": "value", "body": "Đáng tiền trong tầm giá", "evidence": "rất đáng tiền trong tầm giá"}]}`,
  laptops: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "hiệu năng mở nhiều tab mượt, bàn phím gõ êm nhưng pin chỉ trụ được khoảng 4 tiếng"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "performance", "body": "Đa nhiệm mượt mà", "evidence": "hiệu năng mở nhiều tab mượt"},
  {"kind": "pro", "criterion_key": "keyboard", "body": "Bàn phím gõ êm tay", "evidence": "bàn phím gõ êm"},
  {"kind": "con", "criterion_key": "battery", "body": "Pin chỉ dùng được khoảng 4 tiếng", "evidence": "pin chỉ trụ được khoảng 4 tiếng"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "màn hình sáng nét, vỏ nhôm chắc chắn, nhưng thiếu cổng LAN nên hơi bất tiện"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "display", "body": "Màn hình sáng và sắc nét", "evidence": "màn hình sáng nét"},
  {"kind": "pro", "criterion_key": "design", "body": "Vỏ nhôm hoàn thiện chắc chắn", "evidence": "vỏ nhôm chắc chắn"},
  {"kind": "con", "criterion_key": "connectivity", "body": "Thiếu cổng LAN kết nối", "evidence": "thiếu cổng LAN nên hơi bất tiện"}]}
Review ref 4: "good laptop for the price, fast processor and light weight"
Kết quả: {"ref": 4, "points": [
  {"kind": "pro", "criterion_key": "value", "body": "Đáng tiền so với giá", "evidence": "good laptop for the price"},
  {"kind": "pro", "criterion_key": "performance", "body": "Vi xử lý chạy nhanh", "evidence": "fast processor"},
  {"kind": "pro", "criterion_key": "design", "body": "Trọng lượng máy nhẹ", "evidence": "light weight"}]}`,
  smartwatches: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "đo nhịp tim và giấc ngủ khá chuẩn, pin đeo cả tuần mới phải sạc nhưng ra nắng màn hình hơi tối"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "health", "body": "Đo nhịp tim và giấc ngủ chuẩn", "evidence": "đo nhịp tim và giấc ngủ khá chuẩn"},
  {"kind": "pro", "criterion_key": "battery", "body": "Pin dùng được cả tuần", "evidence": "pin đeo cả tuần mới phải sạc"},
  {"kind": "con", "criterion_key": "display", "body": "Màn hình hơi tối khi ra nắng", "evidence": "ra nắng màn hình hơi tối"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "dây đeo nhẹ thoải mái cả ngày, nhận thông báo nhanh nhưng đáng tiền ở mức trung bình vì ít ứng dụng"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "design", "body": "Đeo nhẹ và thoải mái", "evidence": "dây đeo nhẹ thoải mái cả ngày"},
  {"kind": "pro", "criterion_key": "apps", "body": "Nhận thông báo điện thoại nhanh", "evidence": "nhận thông báo nhanh"},
  {"kind": "con", "criterion_key": "apps", "body": "Kho ứng dụng còn ít", "evidence": "ít ứng dụng"}]}`,
  earbuds: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "chất âm tách bạch bass gọn, chống ồn khi đi xe buýt ổn nhưng đeo lâu hơn 2 tiếng hơi cấn tai"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "sound", "body": "Chất âm tách bạch, bass gọn", "evidence": "chất âm tách bạch bass gọn"},
  {"kind": "pro", "criterion_key": "anc", "body": "Chống ồn đi xe buýt ổn", "evidence": "chống ồn khi đi xe buýt ổn"},
  {"kind": "con", "criterion_key": "comfort", "body": "Đeo lâu hơn 2 tiếng hơi cấn tai", "evidence": "đeo lâu hơn 2 tiếng hơi cấn tai"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "pin nghe liên tục bền, kết nối Bluetooth ổn định nhưng micro gọi ngoài đường bị ồn gió"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "battery", "body": "Pin nghe liên tục bền", "evidence": "pin nghe liên tục bền"},
  {"kind": "pro", "criterion_key": "connectivity", "body": "Kết nối Bluetooth ổn định", "evidence": "kết nối Bluetooth ổn định"},
  {"kind": "con", "criterion_key": "calls", "body": "Micro gọi ngoài đường bị ồn gió", "evidence": "micro gọi ngoài đường bị ồn gió"}]}`,
  tvs: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "hình ảnh 4K sắc nét, màu tươi, Google TV chạy mượt nhưng loa theo máy hơi nhỏ khi phòng rộng"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "display", "body": "Hình ảnh 4K sắc nét, màu tươi", "evidence": "hình ảnh 4K sắc nét, màu tươi"},
  {"kind": "pro", "criterion_key": "software", "body": "Hệ điều hành Google TV mượt", "evidence": "Google TV chạy mượt"},
  {"kind": "con", "criterion_key": "sound", "body": "Loa tích hợp hơi nhỏ ở phòng rộng", "evidence": "loa theo máy hơi nhỏ khi phòng rộng"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "chơi game 120Hz rất đã, đủ cổng HDMI 2.1, viền mỏng đẹp và đáng tiền trong tầm giá"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "gaming", "body": "Chơi game 120Hz mượt mà", "evidence": "chơi game 120Hz rất đã"},
  {"kind": "pro", "criterion_key": "connectivity", "body": "Đủ cổng kết nối HDMI 2.1", "evidence": "đủ cổng HDMI 2.1"},
  {"kind": "pro", "criterion_key": "value", "body": "Đáng tiền trong tầm giá", "evidence": "đáng tiền trong tầm giá"}]}`,
  cameras: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "ảnh chụp thiếu sáng ít nhiễu, lấy nét theo mắt rất nhanh nhưng quay 4K lâu hơi ấm máy"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "camera", "body": "Ảnh chụp thiếu sáng ít nhiễu", "evidence": "ảnh chụp thiếu sáng ít nhiễu"},
  {"kind": "pro", "criterion_key": "performance", "body": "Lấy nét theo mắt rất nhanh", "evidence": "lấy nét theo mắt rất nhanh"},
  {"kind": "con", "criterion_key": "video", "body": "Quay 4K lâu máy hơi ấm", "evidence": "quay 4K lâu hơi ấm máy"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "báng cầm chắc tay, pin chụp cả buổi chiều mới hết, rất đáng tiền so với tầm giá"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "design", "body": "Báng cầm chắc tay", "evidence": "báng cầm chắc tay"},
  {"kind": "pro", "criterion_key": "battery", "body": "Pin chụp cả buổi chiều mới hết", "evidence": "pin chụp cả buổi chiều mới hết"},
  {"kind": "pro", "criterion_key": "value", "body": "Đáng tiền so với tầm giá", "evidence": "đáng tiền so với tầm giá"}]}`,
  'air-conditioners': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "máy làm lạnh sâu rất nhanh, chạy đêm êm ru không nghe tiếng nhưng điều khiển remote chữ hơi nhỏ"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "cooling", "body": "Làm lạnh sâu và nhanh", "evidence": "máy làm lạnh sâu rất nhanh"},
  {"kind": "pro", "criterion_key": "noise", "body": "Vận hành ban đêm êm ái", "evidence": "chạy đêm êm ru không nghe tiếng"},
  {"kind": "con", "criterion_key": "ease_of_use", "body": "Chữ trên remote hơi nhỏ", "evidence": "điều khiển remote chữ hơi nhỏ"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "inverter tiết kiệm điện thấy rõ tiền điện tháng giảm, đảo gió bốn chiều dễ chịu và rất đáng tiền"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "energy_efficiency", "body": "Inverter giúp giảm tiền điện rõ rệt", "evidence": "tiết kiệm điện thấy rõ tiền điện tháng giảm"},
  {"kind": "pro", "criterion_key": "features", "body": "Đảo gió bốn chiều dễ chịu", "evidence": "đảo gió bốn chiều dễ chịu"},
  {"kind": "pro", "criterion_key": "value", "body": "Sản phẩm đáng tiền", "evidence": "rất đáng tiền"}]}`,
  refrigerators: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "làm lạnh nhanh giữ rau tươi cả tuần, ngăn đông rộng rãi nhưng lúc mới chạy máy nén hơi ồn"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "cooling", "body": "Làm lạnh nhanh, giữ rau tươi lâu", "evidence": "làm lạnh nhanh giữ rau tươi cả tuần"},
  {"kind": "pro", "criterion_key": "capacity", "body": "Ngăn đông rộng rãi", "evidence": "ngăn đông rộng rãi"},
  {"kind": "con", "criterion_key": "noise", "body": "Máy nén lúc mới chạy hơi ồn", "evidence": "lúc mới chạy máy nén hơi ồn"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "tủ inverter tiết kiệm điện, bảng điều khiển ngoài cửa dễ lau chùi và rất đáng tiền"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "energy_efficiency", "body": "Tiết kiệm điện tốt", "evidence": "tủ inverter tiết kiệm điện"},
  {"kind": "pro", "criterion_key": "ease_of_use", "body": "Bảng điều khiển dễ vệ sinh", "evidence": "bảng điều khiển ngoài cửa dễ lau chùi"},
  {"kind": "pro", "criterion_key": "value", "body": "Đáng tiền khi sử dụng", "evidence": "rất đáng tiền"}]}`,
  'washing-machines': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "giặt sạch vết bẩn và vắt khá khô, bảng điều khiển tiếng Việt dễ chọn chế độ nhưng lúc vắt tốc độ cao hơi rung"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "wash_quality", "body": "Giặt sạch và vắt khô tốt", "evidence": "giặt sạch vết bẩn và vắt khá khô"},
  {"kind": "pro", "criterion_key": "ease_of_use", "body": "Bảng điều khiển tiếng Việt dễ dùng", "evidence": "bảng điều khiển tiếng Việt dễ chọn chế độ"},
  {"kind": "con", "criterion_key": "noise", "body": "Lúc vắt tốc độ cao hơi rung", "evidence": "lúc vắt tốc độ cao hơi rung"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "tiết kiệm điện nước rõ rệt, lồng giặt bền không làm xù vải và giá rất đáng tiền"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "energy_efficiency", "body": "Tiết kiệm điện nước rõ rệt", "evidence": "tiết kiệm điện nước rõ rệt"},
  {"kind": "pro", "criterion_key": "durability", "body": "Lồng giặt bền, ít làm xù vải", "evidence": "lồng giặt bền không làm xù vải"},
  {"kind": "pro", "criterion_key": "value", "body": "Giá cả đáng tiền", "evidence": "giá rất đáng tiền"}]}`,
  'air-purifiers': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "lọc bụi mịn PM2.5 và khử mùi đồ ăn nhanh, chế độ ngủ chạy êm nhưng giá thay lõi lọc hơi cao"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "filtration", "body": "Lọc bụi mịn và khử mùi nhanh", "evidence": "lọc bụi mịn PM2.5 và khử mùi đồ ăn nhanh"},
  {"kind": "pro", "criterion_key": "noise", "body": "Chế độ ngủ vận hành êm", "evidence": "chế độ ngủ chạy êm"},
  {"kind": "con", "criterion_key": "filter_cost", "body": "Chi phí thay lõi lọc hơi cao", "evidence": "giá thay lõi lọc hơi cao"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "cảm biến bụi nhạy, kiểu dáng gọn nhẹ dễ đặt góc phòng và rất đáng tiền"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "features", "body": "Cảm biến bụi hoạt động nhạy", "evidence": "cảm biến bụi nhạy"},
  {"kind": "pro", "criterion_key": "design", "body": "Thiết kế gọn nhẹ, dễ bố trí", "evidence": "kiểu dáng gọn nhẹ dễ đặt góc phòng"},
  {"kind": "pro", "criterion_key": "value", "body": "Đáng tiền trong tầm giá", "evidence": "rất đáng tiền"}]}`,
  supplements: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "uống hết một lọ thấy ngủ sâu hơn, bảng thành phần rõ ràng không chất độn nhưng viên hơi to khó nuốt"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "effectiveness", "body": "Cải thiện giấc ngủ rõ rệt", "evidence": "thấy ngủ sâu hơn"},
  {"kind": "pro", "criterion_key": "ingredients", "body": "Bảng thành phần rõ ràng", "evidence": "bảng thành phần rõ ràng không chất độn"},
  {"kind": "con", "criterion_key": "tolerance", "body": "Viên uống hơi to, khó nuốt", "evidence": "viên hơi to khó nuốt"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "hàng chính hãng có tem kiểm định an toàn, giá dùng lâu dài khá đáng tiền"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "safety", "body": "Có tem kiểm định an toàn", "evidence": "có tem kiểm định an toàn"},
  {"kind": "pro", "criterion_key": "value", "body": "Giá hợp lý khi dùng lâu dài", "evidence": "giá dùng lâu dài khá đáng tiền"}]}`,
  cosmetics: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "thấm nhanh không gây bết dính, dùng 2 tuần da dịu mụn hẳn nhưng vòi bơm hơi cứng khó ấn"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "skin_feel", "body": "Thấm nhanh, không bết dính", "evidence": "thấm nhanh không gây bết dính"},
  {"kind": "pro", "criterion_key": "effectiveness", "body": "Làm dịu mụn sau 2 tuần", "evidence": "dùng 2 tuần da dịu mụn hẳn"},
  {"kind": "con", "criterion_key": "packaging", "body": "Vòi bơm hơi cứng, khó ấn", "evidence": "vòi bơm hơi cứng khó ấn"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "thành phần không cồn dịu nhẹ cho da nhạy cảm nhưng dung tích nhỏ nên tính ra không quá đáng tiền"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "ingredients", "body": "Thành phần không cồn lành tính", "evidence": "thành phần không cồn"},
  {"kind": "pro", "criterion_key": "tolerance", "body": "Dịu nhẹ với da nhạy cảm", "evidence": "dịu nhẹ cho da nhạy cảm"},
  {"kind": "con", "criterion_key": "value", "body": "Dung tích nhỏ so với giá", "evidence": "dung tích nhỏ nên tính ra không quá đáng tiền"}]}`,
  'mother-baby': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "chất liệu nhựa không BPA an toàn cho bé, bình dày dặn bền nhưng cổ bình hơi hẹp khó cọ rửa"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "safety", "body": "Chất liệu không BPA an toàn", "evidence": "nhựa không BPA an toàn cho bé"},
  {"kind": "pro", "criterion_key": "quality", "body": "Thân bình dày dặn và bền", "evidence": "bình dày dặn bền"},
  {"kind": "con", "criterion_key": "ease_of_use", "body": "Cổ bình hơi hẹp, khó cọ rửa", "evidence": "cổ bình hơi hẹp khó cọ rửa"}]}
Review ref 2: "hàng đẹp lắm, đóng gói cẩn thận, 5 sao cho shop, sẽ ủng hộ tiếp nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "bỉm mềm mại thoáng khí bé mặc ngủ đêm thoải mái và giá theo bịch rất đáng tiền"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "comfort", "body": "Mềm mại, thoáng khí cho bé", "evidence": "mềm mại thoáng khí bé mặc ngủ đêm thoải mái"},
  {"kind": "pro", "criterion_key": "value", "body": "Giá theo bịch đáng tiền", "evidence": "giá theo bịch rất đáng tiền"}]}`,
};

const SERVICE_EXAMPLES_BY_CATEGORY: Readonly<Record<string, string>> = {
  services: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "dịch vụ xử lý chuyên nghiệp, nhân viên tư vấn nhiệt tình nhưng thời gian chờ hoàn tất hơi lâu"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "service_quality", "body": "Dịch vụ xử lý chuyên nghiệp", "evidence": "dịch vụ xử lý chuyên nghiệp"},
  {"kind": "pro", "criterion_key": "attitude", "body": "Nhân viên tư vấn nhiệt tình", "evidence": "nhân viên tư vấn nhiệt tình"},
  {"kind": "con", "criterion_key": "speed", "body": "Thời gian hoàn tất hơi lâu", "evidence": "thời gian chờ hoàn tất hơi lâu"}]}
Review ref 2: "cảm ơn đội ngũ nhiều lắm, chúc làm ăn phát đạt nha"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "bảng giá báo trước minh bạch không phụ thu và bảo hành hậu mãi rõ ràng"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "price", "body": "Báo giá minh bạch, không phụ thu", "evidence": "bảng giá báo trước minh bạch không phụ thu"},
  {"kind": "pro", "criterion_key": "reliability", "body": "Chính sách hậu mãi rõ ràng", "evidence": "bảo hành hậu mãi rõ ràng"}]}`,
  'bank-savings': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "lãi suất kỳ hạn 6 tháng cạnh tranh, gửi tiết kiệm trên app rất tiện nhưng tất toán trước hạn bị trừ hết lãi"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "interest_rate", "body": "Lãi suất kỳ hạn 6 tháng tốt", "evidence": "lãi suất kỳ hạn 6 tháng cạnh tranh"},
  {"kind": "pro", "criterion_key": "ease_of_use", "body": "Gửi tiết kiệm qua app tiện lợi", "evidence": "gửi tiết kiệm trên app rất tiện"},
  {"kind": "con", "criterion_key": "price", "body": "Tất toán trước hạn mất hết lãi", "evidence": "tất toán trước hạn bị trừ hết lãi"}]}
Review ref 2: "sẽ tiếp tục gửi tiết kiệm ở ngân hàng dài dài"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "nhân viên quầy hỗ trợ mở sổ nhanh, bảo mật OTP hai lớp yên tâm"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "service_quality", "body": "Nhân viên hỗ trợ mở sổ nhanh", "evidence": "nhân viên quầy hỗ trợ mở sổ nhanh"},
  {"kind": "pro", "criterion_key": "safety", "body": "Bảo mật OTP hai lớp an toàn", "evidence": "bảo mật OTP hai lớp yên tâm"}]}`,
  'internet-telecom': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "tốc độ cáp quang tải file nhanh, kỹ thuật viên lắp đặt gọn gàng nhưng buổi tối thỉnh thoảng bị rớt mạng"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "speed", "body": "Tốc độ cáp quang tải nhanh", "evidence": "tốc độ cáp quang tải file nhanh"},
  {"kind": "pro", "criterion_key": "ease_of_use", "body": "Kỹ thuật viên lắp đặt gọn gàng", "evidence": "kỹ thuật viên lắp đặt gọn gàng"},
  {"kind": "con", "criterion_key": "reliability", "body": "Buổi tối đôi khi bị rớt mạng", "evidence": "buổi tối thỉnh thoảng bị rớt mạng"}]}
Review ref 2: "dùng mạng nhà này nhiều năm rồi nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "giá cước hàng tháng minh bạch đúng hợp đồng và tổng đài xử lý sự cố trong ngày"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "price", "body": "Giá cước minh bạch đúng hợp đồng", "evidence": "giá cước hàng tháng minh bạch đúng hợp đồng"},
  {"kind": "pro", "criterion_key": "service_quality", "body": "Tổng đài xử lý sự cố trong ngày", "evidence": "tổng đài xử lý sự cố trong ngày"}]}`,
  'credit-cards': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "hoàn tiền siêu thị và ăn uống rất tốt, app quản lý sao kê dễ dùng nhưng phí thường niên hơi cao"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "rewards", "body": "Hoàn tiền siêu thị, ăn uống tốt", "evidence": "hoàn tiền siêu thị và ăn uống rất tốt"},
  {"kind": "pro", "criterion_key": "ease_of_use", "body": "App xem sao kê dễ sử dụng", "evidence": "app quản lý sao kê dễ dùng"},
  {"kind": "con", "criterion_key": "price", "body": "Phí thường niên hơi cao", "evidence": "phí thường niên hơi cao"}]}
Review ref 2: "mới mở thẻ xong thấy đẹp quá nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "nhiều ưu đãi phòng chờ sân bay nhưng tổng đài xử lý tra soát giao dịch lỗi hơi chậm"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "features", "body": "Có nhiều ưu đãi phòng chờ", "evidence": "nhiều ưu đãi phòng chờ sân bay"},
  {"kind": "con", "criterion_key": "service_quality", "body": "Xử lý tra soát giao dịch chậm", "evidence": "xử lý tra soát giao dịch lỗi hơi chậm"}]}`,
  'vps-hosting': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "CPU và ổ NVMe chạy nhanh, uptime ổn định cả tháng nhưng giá gia hạn năm sau tăng cao"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "performance", "body": "CPU và ổ NVMe chạy nhanh", "evidence": "CPU và ổ NVMe chạy nhanh"},
  {"kind": "pro", "criterion_key": "reliability", "body": "Uptime ổn định cả tháng", "evidence": "uptime ổn định cả tháng"},
  {"kind": "con", "criterion_key": "price", "body": "Giá gia hạn năm sau tăng cao", "evidence": "giá gia hạn năm sau tăng cao"}]}
Review ref 2: "cảm ơn nhà cung cấp hỗ trợ nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "ticket kỹ thuật phản hồi trong 10 phút, có backup tự động và bảng điều khiển dễ cài SSL"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "service_quality", "body": "Hỗ trợ kỹ thuật phản hồi nhanh", "evidence": "ticket kỹ thuật phản hồi trong 10 phút"},
  {"kind": "pro", "criterion_key": "features", "body": "Có tính năng backup tự động", "evidence": "có backup tự động"},
  {"kind": "pro", "criterion_key": "ease_of_use", "body": "Bảng điều khiển dễ cài SSL", "evidence": "bảng điều khiển dễ cài SSL"}]}`,
};

const ORGANIZATION_EXAMPLES_BY_CATEGORY: Readonly<Record<string, string>> = {
  'real-estate-developers': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "ra sổ hồng đúng cam kết, hợp đồng mua bán minh bạch điều khoản nhưng bàn giao trễ hơn dự kiến 3 tháng"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "legal_track_record", "body": "Ra sổ hồng đúng cam kết", "evidence": "ra sổ hồng đúng cam kết"},
  {"kind": "pro", "criterion_key": "transparency", "body": "Hợp đồng mua bán minh bạch", "evidence": "hợp đồng mua bán minh bạch điều khoản"},
  {"kind": "con", "criterion_key": "delivery_timeliness", "body": "Bàn giao trễ khoảng 3 tháng", "evidence": "bàn giao trễ hơn dự kiến 3 tháng"}]}
Review ref 2: "chủ đầu tư uy tín lắm mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "chất lượng bàn giao căn hộ giống nhà mẫu, nhưng bộ phận hậu mãi xử lý lỗi thấm sau bàn giao hơi chậm"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "handover_quality", "body": "Chất lượng bàn giao đúng nhà mẫu", "evidence": "chất lượng bàn giao căn hộ giống nhà mẫu"},
  {"kind": "con", "criterion_key": "after_sales", "body": "Hậu mãi xử lý lỗi thấm chậm", "evidence": "xử lý lỗi thấm sau bàn giao hơi chậm"}]}`,
  'real-estate-contractors': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "kết cấu bê tông và chống thấm mái làm rất kỹ, tiến độ thi công đúng kế hoạch nhưng khâu sơn bả hoàn thiện còn ẩu"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "structural_quality", "body": "Kết cấu và chống thấm làm kỹ", "evidence": "kết cấu bê tông và chống thấm mái làm rất kỹ"},
  {"kind": "pro", "criterion_key": "schedule_adherence", "body": "Thi công đúng tiến độ", "evidence": "tiến độ thi công đúng kế hoạch"},
  {"kind": "con", "criterion_key": "finishing_me", "body": "Sơn bả hoàn thiện còn ẩu", "evidence": "khâu sơn bả hoàn thiện còn ẩu"}]}
Review ref 2: "cảm ơn đội ngũ thi công rất nhiều"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "công trường giữ an toàn lao động nghiêm túc và bảo hành xử lý nứt tường nhanh chóng"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "safety_compliance", "body": "An toàn lao động nghiêm túc", "evidence": "giữ an toàn lao động nghiêm túc"},
  {"kind": "pro", "criterion_key": "warranty", "body": "Bảo hành xử lý nứt tường nhanh", "evidence": "bảo hành xử lý nứt tường nhanh chóng"}]}`,
  'property-management': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "bảo vệ trực an ninh tốt, khuôn viên sạch sẽ nhưng phí quản lý tăng mà thang máy hay bảo trì chậm"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "security_hygiene", "body": "An ninh tốt, khuôn viên sạch sẽ", "evidence": "bảo vệ trực an ninh tốt, khuôn viên sạch sẽ"},
  {"kind": "con", "criterion_key": "value", "body": "Phí quản lý tăng so với chất lượng", "evidence": "phí quản lý tăng"},
  {"kind": "con", "criterion_key": "maintenance", "body": "Bảo trì thang máy còn chậm", "evidence": "thang máy hay bảo trì chậm"}]}
Review ref 2: "sống ở tòa nhà thấy rất yên tâm"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "ban quản lý tiếp nhận phản ánh cư dân nhiệt tình và công khai thu chi quỹ bảo trì hàng quý"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "response_attitude", "body": "Tiếp nhận phản ánh cư dân nhiệt tình", "evidence": "tiếp nhận phản ánh cư dân nhiệt tình"},
  {"kind": "pro", "criterion_key": "financial_transparency", "body": "Công khai thu chi quỹ bảo trì", "evidence": "công khai thu chi quỹ bảo trì hàng quý"}]}`,
  chains: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "đi nhiều chi nhánh nhưng pha chế giữ vị rất đồng đều, nguyên liệu ổn định, chỉ là giá hơi cao hơn mặt bằng"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "consistency", "body": "Chất lượng pha chế đồng đều giữa các chi nhánh", "evidence": "pha chế giữ vị rất đồng đều"},
  {"kind": "pro", "criterion_key": "quality", "body": "Nguyên liệu ổn định", "evidence": "nguyên liệu ổn định"},
  {"kind": "con", "criterion_key": "value", "body": "Mức giá hơi cao hơn mặt bằng", "evidence": "giá hơi cao hơn mặt bằng"}]}
Review ref 2: "mình rất thích thương hiệu này luôn nha mọi người"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "chi nhánh phủ rộng hầu hết các quận rất tiện ghé, nhưng bộ phận chăm sóc khách hàng phản hồi khiếu nại hơi chậm"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "convenience", "body": "Chi nhánh phủ rộng nhiều quận, tiện ghé", "evidence": "chi nhánh phủ rộng hầu hết các quận rất tiện ghé"},
  {"kind": "con", "criterion_key": "service_attitude", "body": "Chăm sóc khách hàng phản hồi khiếu nại chậm", "evidence": "phản hồi khiếu nại hơi chậm"}]}`,
  banks: `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "app ngân hàng số chuyển khoản 24/7 nhanh mượt và bảo mật OTP sinh trắc học rất yên tâm, nhưng tổng đài hỗ trợ tra soát hơi chậm"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "digital_experience", "body": "App chuyển khoản 24/7 nhanh và mượt", "evidence": "app ngân hàng số chuyển khoản 24/7 nhanh mượt"},
  {"kind": "pro", "criterion_key": "safety", "body": "Bảo mật OTP sinh trắc học yên tâm", "evidence": "bảo mật OTP sinh trắc học rất yên tâm"},
  {"kind": "con", "criterion_key": "service_quality", "body": "Tổng đài hỗ trợ tra soát hơi chậm", "evidence": "tổng đài hỗ trợ tra soát hơi chậm"}]}
Review ref 2: "mình đang dùng tài khoản của ngân hàng này mấy năm rồi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "hệ sinh thái thẻ tín dụng và gửi tiết kiệm online đa dạng ưu đãi, chỉ cần lưu ý một số gói tài khoản phát sinh phí ẩn"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "product_ecosystem", "body": "Thẻ tín dụng và tiết kiệm online đa dạng ưu đãi", "evidence": "hệ sinh thái thẻ tín dụng và gửi tiết kiệm online đa dạng ưu đãi"},
  {"kind": "con", "criterion_key": "fees_transparency", "body": "Một số gói tài khoản có phí ẩn", "evidence": "một số gói tài khoản phát sinh phí ẩn"}]}`,
  'hosting-providers': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "uptime thực tế gần như tuyệt đối suốt nửa năm, NVMe và băng thông rất nhanh nhưng giá gia hạn năm sau hơi cao"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "uptime_reliability", "body": "Uptime ổn định suốt nửa năm", "evidence": "uptime thực tế gần như tuyệt đối suốt nửa năm"},
  {"kind": "pro", "criterion_key": "performance", "body": "Ổ NVMe và băng thông rất nhanh", "evidence": "NVMe và băng thông rất nhanh"},
  {"kind": "con", "criterion_key": "pricing_value", "body": "Giá gia hạn năm sau hơi cao", "evidence": "giá gia hạn năm sau hơi cao"}]}
Review ref 2: "mình đang dùng dịch vụ bên nhà cung cấp này cho công ty"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "ticket hỗ trợ kỹ thuật trực 24/7 phản hồi nhanh, có sẵn backup tự động và chống DDoS ổn"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "support_quality", "body": "Hỗ trợ kỹ thuật 24/7 phản hồi nhanh", "evidence": "ticket hỗ trợ kỹ thuật trực 24/7 phản hồi nhanh"},
  {"kind": "pro", "criterion_key": "security_features", "body": "Có backup tự động và chống DDoS ổn", "evidence": "có sẵn backup tự động và chống DDoS ổn"}]}`,
  'telecom-providers': `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "tốc độ cáp quang tải xuống rất nhanh, sóng 5G phủ rộng nhưng khi đứt cáp biển quốc tế hơi chậm"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "network_speed", "body": "Tốc độ cáp quang tải xuống rất nhanh", "evidence": "tốc độ cáp quang tải xuống rất nhanh"},
  {"kind": "pro", "criterion_key": "coverage_infrastructure", "body": "Sóng 5G phủ rộng", "evidence": "sóng 5G phủ rộng"},
  {"kind": "con", "criterion_key": "coverage_infrastructure", "body": "Băng thông quốc tế chậm khi đứt cáp biển", "evidence": "đứt cáp biển quốc tế hơi chậm"}]}
Review ref 2: "mình dùng nhà mạng này mấy năm rồi nha"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "kỹ thuật lắp đặt nhanh trong ngày, modem Wi-Fi 6 phát ổn nhưng hủy hợp đồng trước hạn có phí phạt hơi cao"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "customer_service", "body": "Kỹ thuật lắp đặt nhanh trong ngày", "evidence": "kỹ thuật lắp đặt nhanh trong ngày"},
  {"kind": "pro", "criterion_key": "equipment_ecosystem", "body": "Modem Wi-Fi 6 phát ổn", "evidence": "modem Wi-Fi 6 phát ổn"},
  {"kind": "con", "criterion_key": "pricing_transparency", "body": "Phí phạt hủy hợp đồng trước hạn hơi cao", "evidence": "hủy hợp đồng trước hạn có phí phạt hơi cao"}]}`,
};

const PLACE_EXAMPLES_MAP = toLookupMap(PLACE_EXAMPLES_BY_CATEGORY);
const PRODUCT_EXAMPLES_MAP = toLookupMap(PRODUCT_EXAMPLES_BY_CATEGORY);
const SERVICE_EXAMPLES_MAP = toLookupMap(SERVICE_EXAMPLES_BY_CATEGORY);
const ORGANIZATION_EXAMPLES_MAP = toLookupMap(ORGANIZATION_EXAMPLES_BY_CATEGORY);

/** The cached instruction block of a category (design 2.1). */
export function reviewAiInstructions(categorySlug: string): string {
  const safeSlug =
    typeof categorySlug === 'string' &&
    categorySlug.length <= MAX_SLUG_LENGTH &&
    !isUnsafeObjectKey(categorySlug)
      ? toWellFormedUtf16(categorySlug)
      : '';
  const criteriaList = denseArrayElements(getRatingCriteria(safeSlug));
  const criteriaLines: string[] = [];
  let hasPackagingCriterion = false;
  for (const c of criteriaList) {
    if (!isPlainRecord(c)) continue;
    const key = ownProp(c, 'key');
    const label = ownProp(c, 'label');
    const labelVi = isPlainRecord(label) ? ownProp(label, 'vi') : undefined;
    if (typeof key !== 'string' || typeof labelVi !== 'string') continue;
    if (key === 'packaging') hasPackagingCriterion = true;
    const hint = criterionHint(safeSlug, key);
    appendArrayElement(criteriaLines, `- ${key}: ${labelVi}${hint ? ` (${hint})` : ''}`);
  }
  const criteria = criteriaLines.join('\n');
  if (Set.prototype.has.call(PLACE_CATEGORY_SLUGS, safeSlug)) {
    const placeExamples =
      (Map.prototype.get.call(PLACE_EXAMPLES_MAP, safeSlug) as string | undefined) ??
      (Map.prototype.get.call(PLACE_EXAMPLES_MAP, 'restaurants') as string);
    return `Bạn đọc review địa điểm do khách trải nghiệm thực tế viết và rút ra ưu điểm, nhược điểm của chính địa điểm này.

Tiêu chí của danh mục này (criterion_key: tên):
${criteria}

Luật:
1. Chỉ lấy điều review nói ra. Không suy ra từ số sao, không đoán, không thêm ý.
2. Mỗi review tối đa ${AI_POINTS_PER_KIND} ưu và ${AI_POINTS_PER_KIND} nhược. Không có ý rõ ràng về địa điểm hoặc trải nghiệm thì trả "points": [] (đây là kết quả bình thường).
3. body: viết lại gọn bằng tiếng Việt, ${REVIEW_POINT_MIN} đến ${REVIEW_POINT_MAX} ký tự, giữ đúng ý và đúng mức độ ("quán hơi ồn" không thành "quán cực kỳ ồn").
4. criterion_key: một khoá trong danh sách trên, hoặc null nếu là ý chung không thuộc tiêu chí nào.
5. evidence: đoạn trích nguyên văn, ngắn, chép đúng từng chữ từ chính review đó (giữ nguyên chữ không dấu, viết tắt, lỗi chính tả). Ít nhất 2 từ.
6. Bỏ qua chuyện đặt đơn giao hàng online, mã giảm giá, khuyến mãi, quà tặng, xu.
7. Không có dòng nào vừa là ưu vừa là nhược. Không lặp ý.
8. Trả đúng một mục cho mỗi ref nhận được.

${placeExamples}`;
  }
  if (Set.prototype.has.call(SERVICE_CATEGORY_SLUGS, safeSlug)) {
    const serviceExamples =
      (Map.prototype.get.call(SERVICE_EXAMPLES_MAP, safeSlug) as string | undefined) ??
      (Map.prototype.get.call(SERVICE_EXAMPLES_MAP, 'services') as string);
    return `Bạn đọc review dịch vụ do người dùng trải nghiệm thực tế viết và rút ra ưu điểm, nhược điểm của chính dịch vụ này.

Tiêu chí của danh mục này (criterion_key: tên):
${criteria}

Luật:
1. Chỉ lấy điều review nói ra. Không suy ra từ số sao, không đoán, không thêm ý.
2. Mỗi review tối đa ${AI_POINTS_PER_KIND} ưu và ${AI_POINTS_PER_KIND} nhược. Không có ý rõ ràng về dịch vụ thì trả "points": [] (đây là kết quả bình thường).
3. body: viết lại gọn bằng tiếng Việt, ${REVIEW_POINT_MIN} đến ${REVIEW_POINT_MAX} ký tự, giữ đúng ý và đúng mức độ ("hỗ trợ hơi chậm" không thành "hỗ trợ cực kỳ tệ").
4. criterion_key: một khoá trong danh sách trên, hoặc null nếu là ý chung không thuộc tiêu chí nào.
5. evidence: đoạn trích nguyên văn, ngắn, chép đúng từng chữ từ chính review đó (giữ nguyên chữ không dấu, viết tắt, lỗi chính tả). Ít nhất 2 từ.
6. Bỏ qua chuyện khuyến mãi, quà tặng, mã giới thiệu, bình luận không nói về dịch vụ.
7. Không có dòng nào vừa là ưu vừa là nhược. Không lặp ý.
8. Trả đúng một mục cho mỗi ref nhận được.

${serviceExamples}`;
  }
  if (Set.prototype.has.call(ORGANIZATION_CATEGORY_SLUGS, safeSlug)) {
    const orgExamples =
      (Map.prototype.get.call(ORGANIZATION_EXAMPLES_MAP, safeSlug) as string | undefined) ??
      (Map.prototype.get.call(ORGANIZATION_EXAMPLES_MAP, 'real-estate-developers') as string);
    const orgIntro =
      safeSlug === 'chains'
        ? 'Bạn đọc review tổ chức chuỗi thương hiệu do khách hàng trải nghiệm thực tế viết và rút ra ưu điểm, nhược điểm của chính chuỗi này.'
        : safeSlug === 'banks'
          ? 'Bạn đọc review tổ chức ngân hàng do khách hàng trải nghiệm thực tế viết và rút ra ưu điểm, nhược điểm của chính ngân hàng này.'
          : safeSlug === 'hosting-providers'
            ? 'Bạn đọc review nhà cung cấp dịch vụ hosting, VPS và cloud do khách hàng trải nghiệm thực tế viết và rút ra ưu điểm, nhược điểm của chính đơn vị này.'
            : safeSlug === 'telecom-providers'
              ? 'Bạn đọc review nhà mạng viễn thông và ISP do khách hàng trải nghiệm thực tế viết và rút ra ưu điểm, nhược điểm của chính nhà mạng này.'
              : 'Bạn đọc review tổ chức và đơn vị bất động sản do khách hàng hoặc cư dân trải nghiệm thực tế viết và rút ra ưu điểm, nhược điểm của chính đơn vị này.';
    return `${orgIntro}

Tiêu chí của danh mục này (criterion_key: tên):
${criteria}

Luật:
1. Chỉ lấy điều review nói ra. Không suy ra từ số sao, không đoán, không thêm ý.
2. Mỗi review tối đa ${AI_POINTS_PER_KIND} ưu và ${AI_POINTS_PER_KIND} nhược. Không có ý rõ ràng về đơn vị hoặc trải nghiệm thì trả "points": [] (đây là kết quả bình thường).
3. body: viết lại gọn bằng tiếng Việt, ${REVIEW_POINT_MIN} đến ${REVIEW_POINT_MAX} ký tự, giữ đúng ý và đúng mức độ ("xử lý hơi chậm" không thành "không bao giờ xử lý").
4. criterion_key: một khoá trong danh sách trên, hoặc null nếu là ý chung không thuộc tiêu chí nào.
5. evidence: đoạn trích nguyên văn, ngắn, chép đúng từng chữ từ chính review đó (giữ nguyên chữ không dấu, viết tắt, lỗi chính tả). Ít nhất 2 từ.
6. Bỏ qua chuyện quảng cáo, môi giới, khuyến mãi, quà tặng, bình luận không liên quan.
7. Không có dòng nào vừa là ưu vừa là nhược. Không lặp ý.
8. Trả đúng một mục cho mỗi ref nhận được.

${orgExamples}`;
  }
  const rule6 =
    Set.prototype.has.call(E3_RETAIL_CATEGORY_SLUGS, safeSlug) && hasPackagingCriterion
      ? '6. Bỏ qua chuyện giao hàng của đơn vị vận chuyển, người bán, khuyến mãi, quà tặng, xu (chỉ xét bao bì của chính sản phẩm nếu thuộc tiêu chí packaging).'
      : '6. Bỏ qua chuyện giao hàng, đóng gói, người bán, khuyến mãi, quà tặng, xu.';
  const examples =
    (Map.prototype.get.call(PRODUCT_EXAMPLES_MAP, safeSlug) as string | undefined) ?? EXAMPLES;
  return `Bạn đọc review sản phẩm do người mua viết trên sàn thương mại điện tử và rút ra ưu điểm, nhược điểm của chính sản phẩm.

Tiêu chí của ngành hàng này (criterion_key: tên):
${criteria}

Luật:
1. Chỉ lấy điều review nói ra. Không suy ra từ số sao, không đoán, không thêm ý.
2. Mỗi review tối đa ${AI_POINTS_PER_KIND} ưu và ${AI_POINTS_PER_KIND} nhược. Không có ý rõ ràng về sản phẩm thì trả "points": [] (đây là kết quả bình thường).
3. body: viết lại gọn bằng tiếng Việt, ${REVIEW_POINT_MIN} đến ${REVIEW_POINT_MAX} ký tự, giữ đúng ý và đúng mức độ ("pin hơi yếu" không thành "pin rất tệ").
4. criterion_key: một khoá trong danh sách trên, hoặc null nếu là ý chung không thuộc tiêu chí nào.
5. evidence: đoạn trích nguyên văn, ngắn, chép đúng từng chữ từ chính review đó (giữ nguyên chữ không dấu, viết tắt, lỗi chính tả). Ít nhất 2 từ.
${rule6}
7. Không có dòng nào vừa là ưu vừa là nhược. Không lặp ý.
8. Trả đúng một mục cho mỗi ref nhận được.

${examples}`;
}

/** The user message: the reviews with their temporary refs, as JSON. */
export function reviewAiUserMessage(reviews: readonly { ref: number; text: string }[]): string {
  const payload: Array<{ ref: number; text: string }> = [];
  disablePrototypeToJson(payload);
  for (const r of denseArrayElements(reviews)) {
    if (!isPlainRecord(r)) continue;
    const ref = ownProp(r, 'ref');
    const text = ownProp(r, 'text');
    if (typeof ref !== 'number' || !Number.isSafeInteger(ref) || typeof text !== 'string') {
      continue;
    }
    const item = disablePrototypeToJson({} as { ref: number; text: string });
    defineOwnDataProperty(item, 'ref', normalizeZero(ref));
    defineOwnDataProperty(
      item,
      'text',
      sliceCodePoints(text, MAX_AI_TEXT_SCAN_CHARS).normalize('NFC')
    );
    appendArrayElement(payload, item);
  }
  return `Các review cần đọc (JSON):\n${JSON.stringify(payload)}`;
}

/** The structured output schema of a category: criterion_key limited to its keys. */
export function reviewAiOutputSchema(categorySlug: string): Record<string, unknown> {
  const safeSlug =
    typeof categorySlug === 'string' &&
    categorySlug.length <= MAX_SLUG_LENGTH &&
    !isUnsafeObjectKey(categorySlug)
      ? toWellFormedUtf16(categorySlug)
      : '';
  const keys: string[] = [];
  disablePrototypeToJson(keys);
  for (const c of denseArrayElements(getRatingCriteria(safeSlug))) {
    if (!isPlainRecord(c)) continue;
    const key = ownProp(c, 'key');
    if (typeof key === 'string' && !isUnsafeObjectKey(key)) {
      appendArrayElement(keys, key);
    }
  }
  return disablePrototypeToJson({
    type: 'object',
    properties: disablePrototypeToJson({
      reviews: disablePrototypeToJson({
        type: 'array',
        items: disablePrototypeToJson({
          type: 'object',
          properties: disablePrototypeToJson({
            ref: disablePrototypeToJson({ type: 'integer' }),
            points: disablePrototypeToJson({
              type: 'array',
              items: disablePrototypeToJson({
                type: 'object',
                properties: disablePrototypeToJson({
                  kind: disablePrototypeToJson({
                    type: 'string',
                    enum: disablePrototypeToJson(['pro', 'con']),
                  }),
                  criterion_key: disablePrototypeToJson({
                    anyOf: disablePrototypeToJson([
                      disablePrototypeToJson({ type: 'string', enum: keys }),
                      disablePrototypeToJson({ type: 'null' }),
                    ]),
                  }),
                  body: disablePrototypeToJson({ type: 'string' }),
                  evidence: disablePrototypeToJson({ type: 'string' }),
                }),
                required: disablePrototypeToJson(['kind', 'criterion_key', 'body', 'evidence']),
                additionalProperties: false,
              }),
            }),
          }),
          required: disablePrototypeToJson(['ref', 'points']),
          additionalProperties: false,
        }),
      }),
    }),
    required: disablePrototypeToJson(['reviews']),
    additionalProperties: false,
  });
}

/** One line as rate.store_review_ai_points takes it. */
export interface AiPoint {
  kind: 'pro' | 'con';
  criterion_key: string | null;
  body: string;
  evidence: string;
  match: 'exact' | 'unaccented';
}

/** Why the job dropped a line (counted, never logged with text). */
export type AiRejectReason =
  'shape' | 'evidence' | 'length' | 'criterion' | 'evasive' | 'duplicate' | 'too_many';

/**
 * What the evidence check compares: the compared form of a line
 * (comparablePoint: lower case, punctuation as spaces, spaces collapsed), the
 * same form rate.store_review_ai_points compares with
 * rate.review_point_compare, so a quote the job calls exact the writer finds.
 */
export function evidenceForm(text: string): string {
  if (typeof text !== 'string') return '';
  return comparablePoint(storedPoint(sliceCodePoints(text, MAX_AI_TEXT_SCAN_CHARS)));
}

/** The same without diacritics (đ as d): the fallback for unaccented reviews. */
export function unaccentedForm(text: string): string {
  if (typeof text !== 'string') return '';
  return evidenceForm(text)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/gu, 'd')
    .normalize('NFC');
}

/** Where an evidence quote is found in its own review, or null (design 7.2). */
export function evidenceMatch(review: string, evidence: string): 'exact' | 'unaccented' | null {
  if (typeof review !== 'string' || typeof evidence !== 'string') return null;
  const safeReview = sliceCodePoints(review, MAX_AI_TEXT_SCAN_CHARS);
  const safeEvidence = sliceCodePoints(evidence, MAX_AI_TEXT_SCAN_CHARS);
  const quote = evidenceForm(safeEvidence);
  // Two words in the compared form, as the writer counts them ("đẹp :)" is one).
  if (!quote.includes(' ')) return null;
  if (evidenceForm(safeReview).includes(quote)) return 'exact';
  if (unaccentedForm(safeReview).includes(unaccentedForm(safeEvidence))) return 'unaccented';
  return null;
}

/** What the checks made of one review's lines. */
export interface CheckedReview {
  points: AiPoint[];
  rejected: Record<AiRejectReason, number>;
}

const emptyRejects = (): Record<AiRejectReason, number> => ({
  shape: 0,
  evidence: 0,
  length: 0,
  criterion: 0,
  evasive: 0,
  duplicate: 0,
  too_many: 0,
});

/**
 * The lines of one review that pass (design 7.2): a known kind; a key of the
 * category or null; a body of 5 to 150 characters with words, as the writer
 * stores it; no evasive con; no line twice, nor as a pro and a con; evidence
 * found in this review's own text; at most 3 a side, in the model's order.
 */
export function checkReviewPoints(
  reviewText: string,
  categorySlug: string,
  raw: unknown,
  criteriaVersion?: number | null
): CheckedReview {
  const rejected = emptyRejects();
  const safeReviewText =
    typeof reviewText === 'string' ? sliceCodePoints(reviewText, MAX_AI_TEXT_SCAN_CHARS) : '';
  const safeSlug =
    typeof categorySlug === 'string' &&
    categorySlug.length <= MAX_SLUG_LENGTH &&
    !isUnsafeObjectKey(categorySlug)
      ? toWellFormedUtf16(categorySlug)
      : '';
  const safeCriteriaVersion =
    typeof criteriaVersion === 'number' && Number.isSafeInteger(criteriaVersion)
      ? criteriaVersion
      : null;
  const keys = new Set<string>();
  for (const c of denseArrayElements(getRatingCriteria(safeSlug, safeCriteriaVersion))) {
    if (!isPlainRecord(c)) continue;
    const key = ownProp(c, 'key');
    if (typeof key === 'string' && !isUnsafeObjectKey(key)) {
      keys.add(key);
    }
  }
  const points: AiPoint[] = [];
  const seen = new Set<string>();
  let proCount = 0;
  let conCount = 0;
  if (!safeIsArray(raw)) {
    return { points, rejected };
  }
  let rawLength = 0;
  try {
    rawLength = raw.length;
  } catch {
    return { points, rejected };
  }
  if (typeof rawLength !== 'number' || !Number.isSafeInteger(rawLength) || rawLength <= 0) {
    return { points, rejected };
  }
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(raw);
  } catch {
    return { points, rejected };
  }
  let inspected = 0;
  for (let i = 0; i < rawKeys.length; i += 1) {
    const indexKey = rawKeys[i]!;
    if (!isArrayIndexKey(indexKey, rawLength)) continue;
    if (inspected >= MAX_DENSE_ARRAY_ITEMS) break;
    inspected += 1;
    let hasOwn = false;
    try {
      hasOwn = Object.hasOwn(raw, indexKey);
    } catch {
      rejected.shape += 1;
      continue;
    }
    if (!hasOwn) {
      continue;
    }
    let item: unknown;
    try {
      item = raw[Number(indexKey)];
    } catch {
      rejected.shape += 1;
      continue;
    }
    if (!isPlainRecord(item)) {
      rejected.shape += 1;
      continue;
    }
    const kind = ownProp(item, 'kind');
    const rawBody = ownProp(item, 'body');
    const rawEvidence = ownProp(item, 'evidence');
    const rawKey = ownProp(item, 'criterion_key');
    if (
      (kind !== 'pro' && kind !== 'con') ||
      typeof rawBody !== 'string' ||
      typeof rawEvidence !== 'string' ||
      (rawKey !== null && typeof rawKey !== 'string')
    ) {
      rejected.shape += 1;
      continue;
    }
    const key = rawKey;
    if (key !== null && (isUnsafeObjectKey(key) || !keys.has(key))) {
      rejected.criterion += 1;
      continue;
    }
    if (rawBody.length > MAX_AI_TEXT_SCAN_CHARS) {
      rejected.length += 1;
      continue;
    }
    const body = storedPoint(toWellFormedUtf16(rawBody));
    const length = [...body].length;
    if (length < REVIEW_POINT_MIN || length > REVIEW_POINT_MAX || !hasContent(body)) {
      rejected.length += 1;
      continue;
    }
    if (kind === 'con' && isEvasiveCon(body)) {
      rejected.evasive += 1;
      continue;
    }
    if (rawEvidence.length > MAX_AI_TEXT_SCAN_CHARS) {
      rejected.evidence += 1;
      continue;
    }
    const evidence = storedPoint(toWellFormedUtf16(rawEvidence));
    const match =
      [...evidence].length <= EVIDENCE_MAX ? evidenceMatch(safeReviewText, evidence) : null;
    if (match === null) {
      rejected.evidence += 1;
      continue;
    }
    const compared = comparablePoint(body);
    if (seen.has(compared)) {
      rejected.duplicate += 1;
      continue;
    }
    const currentKindCount = kind === 'pro' ? proCount : conCount;
    if (currentKindCount >= AI_POINTS_PER_KIND) {
      rejected.too_many += 1;
      continue;
    }
    seen.add(compared);
    if (kind === 'pro') {
      proCount += 1;
    } else {
      conCount += 1;
    }
    const point = {} as AiPoint;
    defineOwnDataProperty(point, 'kind', kind);
    defineOwnDataProperty(point, 'criterion_key', key);
    defineOwnDataProperty(point, 'body', body);
    defineOwnDataProperty(point, 'evidence', evidence);
    defineOwnDataProperty(point, 'match', match);
    appendArrayElement(points, point);
  }
  return { points, rejected };
}

/** USD for a usage at a model's batch prices, cache reads and writes included. */
export function batchCostUsd(
  model: ReviewAiModel,
  usage: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  }
): number {
  if (!isReviewAiModel(model) || !isPlainRecord(usage)) return 0;
  const price = Map.prototype.get.call(REVIEW_AI_MODEL_MAP, model) as
    { readonly input: number; readonly output: number; readonly monthlyCapUsd: number } | undefined;
  if (!price) return 0;
  const mTokens = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v / 1_000_000 : 0;
  const usd =
    (mTokens(ownProp(usage, 'input_tokens')) * price.input +
      mTokens(ownProp(usage, 'cache_read_input_tokens')) * price.input * CACHE_READ_FACTOR +
      mTokens(ownProp(usage, 'cache_creation_input_tokens')) * price.input * CACHE_WRITE_FACTOR +
      mTokens(ownProp(usage, 'output_tokens')) * price.output) *
    BATCH_DISCOUNT;
  return Number.isFinite(usd) ? normalizeZero(usd) : Number.POSITIVE_INFINITY;
}

/**
 * The most a batch can cost before it is sent (design 8): every request at its
 * output ceiling, its input counted at 2 characters a token (Vietnamese runs
 * dense; real counts are lower) with no cache hit
 * (the instruction block written to the cache each time).
 */
export function reserveUsd(
  model: ReviewAiModel,
  requests: readonly { instructions: string; message: string }[]
): number {
  if (!isReviewAiModel(model)) return 0;
  let total = 0;
  for (const r of denseArrayElements(requests)) {
    if (!isPlainRecord(r)) continue;
    const instructions = ownProp(r, 'instructions');
    const message = ownProp(r, 'message');
    if (typeof instructions !== 'string' || typeof message !== 'string') continue;
    const instructionTokens = Math.ceil(instructions.length / 2);
    const messageTokens = Math.ceil(message.length / 2);
    const usageObj = {} as {
      input_tokens: number;
      cache_creation_input_tokens: number;
      output_tokens: number;
    };
    defineOwnDataProperty(usageObj, 'input_tokens', messageTokens);
    defineOwnDataProperty(usageObj, 'cache_creation_input_tokens', instructionTokens);
    defineOwnDataProperty(usageObj, 'output_tokens', REQUEST_MAX_TOKENS);
    const reqCost = batchCostUsd(model, usageObj);
    if (Number.isFinite(reqCost)) {
      total += reqCost;
    }
  }
  if (!Number.isFinite(total) || total <= 0) return 0;
  return normalizeZero(Math.ceil(total * 10_000) / 10_000);
}

/**
 * A product's pros and cons, built from its reviews' pro and con lines
 * (DOS/Rate#1546, design #1531 section 5.1, D9). Code only, no AI: lines are
 * normalised, given a criterion, clustered by shared words, counted once per
 * writer by trust weight, decayed by age and filtered for display. Lines AI
 * extracted from marketplace reviews count at half weight
 * (POINT_AI_WEIGHT_SHARE), so they can add to a point but one wrong
 * extraction never shows alone.
 *
 * Plain data and functions only, like the rest of `rules`, and no database:
 * the importer job reads `rate.review_points` into PointLine values and
 * writes the clusters to `rate.product_points`.
 */
import { getRatingCriteria } from './rating-criteria.js';
import {
  REVIEW_POINT_MAX,
  REVIEW_POINT_MIN,
  comparablePoint,
  hasContent,
  isEvasiveCon,
} from './review-form.js';

/** Two lines join a cluster when this share of their words is shared. */
export const POINT_CLUSTER_OVERLAP = 0.6;
/** D9: a point shows with this many distinct writers... */
export const POINT_MIN_WRITERS = 2;
/**
 * ...whose decayed weights, each writer counting at most
 * POINT_WRITER_SHARE_CAP, sum to at least this; or with one expert.
 */
export const POINT_MIN_SUPPORT = 1.5;
/**
 * The most one writer adds toward POINT_MIN_SUPPORT, so one heavy writer and
 * a near-zero one (3 + 0.01) are not two real voices. Ranking still uses the
 * full support.
 */
export const POINT_WRITER_SHARE_CAP = 1;
/** A writer's weight counts at most this, as in the product rating. */
export const POINT_WEIGHT_CAP = 3;
/**
 * A line AI extracted from a marketplace review (`method: 'ai'`) counts this
 * share of its writer's decayed weight, after the per-writer cap
 * (POINT_WRITER_SHARE_CAP): 0.5 x min(weight, 1). Its review still counts as
 * one writer, so a point from marketplace reviews alone needs three of them
 * to reach POINT_MIN_SUPPORT, and one wrong extraction never shows on its own
 * (DOS/Rate#1531, `2026-11-03-ai-review-points.html` section 9, D4 option b).
 */
export const POINT_AI_WEIGHT_SHARE = 0.5;
/** Pros and cons shown per criterion, each side. */
export const PRODUCT_CRITERION_POINTS_MAX = 3;
/** Pros and cons shown in the product summary, each side. */
export const PRODUCT_POINTS_MAX = 5;

const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365.25 * DAY_MS;
/** A line's weight halves every 12 months (design 5.3). */
export const POINT_HALF_LIFE_MS = YEAR_MS;
/** A cluster nobody mentioned for 18 months is hidden (design 5.3). */
export const POINT_SILENT_MS = 1.5 * YEAR_MS;

export type PointKind = 'pro' | 'con';

/** One pro or con line of a review, as the importer reads it. */
export interface PointLine {
  /** `rate.review_points.id`. */
  id: string;
  reviewId: string;
  /** Who wrote it: a user id, or a marketplace reviewer key. */
  writerId: string;
  kind: PointKind;
  /** The line's own criterion, or null for a pro or con of the whole review. */
  criterionKey: string | null;
  body: string;
  /** The review's trust weight; 0 means the gate excluded it. */
  weight: number;
  /** A review Rate published as an expert's (reviewer_type = 'expert'). */
  isExpert: boolean;
  /** When the review was written (ISO string or Date). */
  writtenAt: string | Date;
  /**
   * `rate.review_points.method`: 'ai' for a line extracted by AI from a
   * marketplace review, which counts at POINT_AI_WEIGHT_SHARE and never as
   * an expert's; the writer's own lines otherwise.
   */
  method?: 'writer' | 'ai';
  /**
   * `rate.reviews.criteria_version` the line's review was written with, or
   * null/undefined to resolve against the category's newest criteria list.
   */
  criteriaVersion?: number | null;
}

/** Options of aggregateProductPoints. */
export interface ProductPointsOptions {
  /**
   * Leave out every line AI extracted (`method: 'ai'`), as if none were
   * stored: the switch that hides them without deleting anything.
   */
  hideAiLines?: boolean;
}

/** A cluster of lines, as `rate.product_points` stores it. */
export interface PointCluster {
  /** Stable within one run: criterion, kind and the first line's id. */
  key: string;
  criterionKey: string | null;
  kind: PointKind;
  /** The line most writers wrote alike, in its writer's words. */
  label: string;
  /** Distinct writers' decayed, capped weights, at two decimals. */
  support: number;
  reviewerCount: number;
  /**
   * Of reviewerCount, the marketplace reviews counted only through lines AI
   * extracted ("trong đó N review trên sàn"). A point with a writer's own line
   * has reviewerCount > aiReviewerCount and ranks before AI-only points.
   */
  aiReviewerCount: number;
  hasExpert: boolean;
  firstSeen: Date;
  lastSeen: Date;
  /** Every counted line in the cluster, for `review_points.cluster_id`. */
  lineIds: string[];
  /** Whether it passes D9 and is not silent (design 5.3). */
  visible: boolean;
}

export interface PointSides {
  pros: PointCluster[];
  cons: PointCluster[];
}

export interface ProductPoints {
  /** Every cluster, shown or not, in display order. */
  clusters: PointCluster[];
  /** Shown points per criterion key; '' holds the whole-review ("Chung") ones. */
  byCriterion: Record<string, PointSides>;
  /** The product summary: up to five each side, a passing con always kept. */
  summary: PointSides;
  /** Distinct reviews whose lines were counted ("Tóm tắt từ N review"). */
  reviewCount: number;
  /** Of reviewCount, those counted only through AI lines ("trong đó N review trên sàn"). */
  aiReviewCount: number;
  /** The run's clock, shown as "Cập nhật ngày ...". */
  updatedAt: Date;
}

// The rules' import check reads quotes on an export line as a module path.
const EMPTY = '';
const SPACE = ' ';
/** The bucket of a whole-review point ("Chung"). */
export const GENERAL_POINTS = EMPTY;

// Unpaired UTF-16 surrogate halves (rejected by PostgreSQL JSONB/UTF-8).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_POINT_TEXT_LENGTH = 2000;
const MAX_POINT_BODY_INPUT_LENGTH = 4096;
const MAX_KEY_LENGTH = 128;
const MAX_ID_LENGTH = 256;
const MAX_DATE_STRING_LENGTH = 128;
const MAX_TOKENS = 256;
const MAX_TOKEN_LENGTH = 128;
const MAX_LINES = 5000;

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function clipCodePoints(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, EMPTY);
}

function hasLoneSurrogate(value: string): boolean {
  LONE_SURROGATE_RE.lastIndex = 0;
  return LONE_SURROGATE_RE.test(value);
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function safeGetOwn(
  record: unknown,
  key: string
): { ok: true; value: unknown } | { ok: false } {
  if (!isPlainRecord(record) || UNSAFE_KEYS.has(key)) {
    return { ok: true, value: undefined };
  }
  try {
    if (!Object.hasOwn(record, key)) return { ok: true, value: undefined };
    return { ok: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachDenseOwnElement(
  values: unknown,
  maxItems: number,
  visitor: (item: unknown) => void
): void {
  if (!safeIsArray(values)) return;
  let length: number;
  try {
    length = values.length;
  } catch {
    return;
  }
  if (
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length <= 0
  ) {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(values);
  } catch {
    return;
  }
  let inspected = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    if (inspected >= maxItems) break;
    inspected += 1;
    let item: unknown;
    try {
      if (!Object.hasOwn(values, key)) continue;
      item = values[Number(key)];
    } catch {
      continue;
    }
    visitor(item);
  }
}

function safeDateMs(value: unknown): number | null {
  let isDateInstance = false;
  try {
    isDateInstance = value instanceof Date;
  } catch {
    return null;
  }
  if (!isDateInstance) return null;
  try {
    const ms = Date.prototype.getTime.call(value);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function toTokenSet(values: unknown): Set<string> {
  const out = new Set<string>();
  forEachDenseOwnElement(values, MAX_TOKENS, (item) => {
    if (typeof item !== 'string') return;
    const cleaned = stripLoneSurrogates(clipCodePoints(item, MAX_TOKEN_LENGTH));
    if (cleaned.length > 0) out.add(cleaned);
  });
  return out;
}

// Intensifiers and particles that do not change what a line says
// ("pin khá trâu" is "pin trâu").
const FILLER = new Set([
  'khá',
  'rất',
  'hơi',
  'quá',
  'lắm',
  'cực',
  'siêu',
  'cũng',
  'thì',
  'là',
  'ạ',
  'nhé',
  'nha',
  'hề',
]);
const NEGATED = 'không_';
// A negation joins the next word, so "pin không trâu" never matches
// "pin trâu" by sharing "pin" and "trâu".
const NEGATION = new Set([
  'không',
  'ko',
  'k',
  'kh',
  'khum',
  'hok',
  'chưa',
  'chẳng',
  'chả',
]);

/** A word without diacritics, "đ" as "d". */
function plainWord(word: string): string {
  return word
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd');
}

/**
 * The words two lines are compared by: the comparable line (diacritics
 * kept, design 5.1) without filler words, each negation joined to the word
 * after it ("không_trâu").
 */
export function pointTokens(text: string): string[] {
  if (!isString(text)) return [];
  const bounded = clipCodePoints(text, MAX_POINT_TEXT_LENGTH);
  const words = comparablePoint(stripLoneSurrogates(bounded))
    .split(SPACE)
    .filter((word) => word && !FILLER.has(word));
  const tokens: string[] = [];
  for (let i = 0; i < words.length && tokens.length < MAX_TOKENS; i += 1) {
    const word = words[i]!;
    if (NEGATION.has(word) && i + 1 < words.length) {
      appendItem(tokens, `${NEGATED}${words[i + 1]}`);
      i += 1;
    } else {
      appendItem(tokens, NEGATION.has(word) ? 'không' : word);
    }
  }
  return tokens;
}

/**
 * The share of words two lines have in common: twice the shared distinct
 * words over both lines' distinct words (the Dice coefficient), from 0 to 1.
 */
export function wordOverlap(
  a: readonly string[],
  b: readonly string[]
): number {
  const left = toTokenSet(a);
  const right = toTokenSet(b);
  if (left.size + right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  const result = (2 * shared) / (left.size + right.size);
  return Number.isFinite(result) && result > 0 ? result : 0;
}

// Keywords per criterion, written with diacritics. The analyzer's aspect
// words (battery, display, camera, audio, performance) are the start. A word
// whose plain form is a common word is left out: "đơ" and "đo" read "do"
// (because), "chờ" reads "cho", "êm" reads "em", "cầm" and "cam" read
// the colour, "mắc" reads "Mac".
const CRITERION_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  battery: ['pin', 'sạc', 'mah', 'sạc nhanh', 'thời lượng', 'củ sạc'],
  display: [
    'màn hình',
    'màn',
    'hiển thị',
    'độ sáng',
    'tần số quét',
    'nit',
    'ám màu',
    'chói',
  ],
  camera: [
    'camera',
    'chụp',
    'chụp ảnh',
    'quay',
    'quay phim',
    'selfie',
    'zoom',
    'góc rộng',
  ],
  performance: [
    'hiệu năng',
    'mượt',
    'lag',
    'giật',
    'chip',
    'game',
    'chơi game',
    'cấu hình',
    'ram',
    'xử lý',
  ],
  design: [
    'thiết kế',
    'bền',
    'nhẹ',
    'nặng',
    'vỏ',
    'khung',
    'mỏng',
    'chắc chắn',
    'chống nước',
    'ngoại hình',
  ],
  value: ['giá', 'tiền', 'đáng tiền', 'rẻ', 'đắt', 'hời'],
  sound: ['âm thanh', 'chất âm', 'loa', 'bass', 'treble', 'âm lượng'],
  software: ['phần mềm', 'ứng dụng', 'cập nhật', 'ios', 'android', 'giao diện'],
  keyboard: ['bàn phím', 'phím', 'touchpad', 'trackpad'],
  thermals: ['nóng', 'nhiệt', 'quạt', 'ồn', 'tản nhiệt'],
  health: [
    'sức khoẻ',
    'sức khỏe',
    'nhịp tim',
    'spo2',
    'giấc ngủ',
    'ngủ',
    'bước chân',
  ],
  apps: [
    'ứng dụng',
    'app',
    'kết nối',
    'thông báo',
    'bluetooth',
    'wifi',
    'gps',
    'nfc',
  ],
  anc: ['chống ồn', 'anc', 'xuyên âm', 'cách âm'],
  comfort: ['đeo', 'thoải mái', 'đau tai', 'vừa tai', 'cấn'],
  calls: ['mic', 'micro', 'gọi', 'cuộc gọi', 'đàm thoại', 'nghe gọi'],
  connectivity: ['cổng kết nối', 'hdmi', 'earc', 'usb', 'kết nối', 'wifi'],
  cooling: [
    'làm lạnh',
    'làm mát',
    'mát lạnh',
    'bảo quản',
    'ngăn đá',
    'đông lạnh',
  ],
  energy_efficiency: [
    'tiết kiệm điện',
    'inverter',
    'tiền điện',
    'điện năng',
    'tiêu thụ điện',
  ],
  noise: ['độ ồn', 'êm ái', 'rung', 'tiếng ồn', 'chống rung'],
  durability: ['độ bền', 'bền bỉ', 'linh kiện', 'máy nén', 'bảo hành'],
  features: ['tính năng', 'chế độ', 'tiện ích', 'tự vệ sinh', 'cảm biến'],
  capacity: ['dung tích', 'ngăn chứa', 'rộng rãi', 'sức chứa'],
  wash_quality: ['giặt sạch', 'vắt', 'vết bẩn', 'sấy', 'nước giặt'],
  filtration: ['lọc khí', 'bụi mịn', 'pm2.5', 'hepa', 'khử mùi', 'lọc bụi'],
  filter_cost: ['lõi lọc', 'màng lọc', 'thay lõi', 'thay màng', 'chi phí lõi'],
  service_quality: ['chất lượng', 'dịch vụ', 'sạch', 'ngon'],
  price: ['giá', 'tiền', 'rẻ', 'đắt'],
  attitude: ['thái độ', 'nhân viên', 'phục vụ', 'nhiệt tình', 'lịch sự'],
  speed: ['nhanh', 'chậm', 'đợi', 'lâu'],
  effectiveness: [
    'hiệu quả',
    'tác dụng',
    'công dụng',
    'cải thiện',
    'hấp thu',
    'chuyển biến',
    'rõ rệt',
  ],
  ingredients: [
    'thành phần',
    'hoạt chất',
    'dưỡng chất',
    'vitamin',
    'collagen',
    'công thức',
    'lành tính',
    'không cồn',
  ],
  tolerance: [
    'kích ứng',
    'dị ứng',
    'tác dụng phụ',
    'khó tiêu',
    'đau bụng',
    'nổi mụn',
    'hợp da',
    'dung nạp',
  ],
  packaging: [
    'bao bì',
    'đóng gói',
    'vòi xịt',
    'chai lọ',
    'tem niêm phong',
    'bảo quản',
    'packaging',
  ],
  skin_feel: [
    'thấm nhanh',
    'bết dính',
    'nhờn rít',
    'mềm mịn',
    'ẩm mượt',
    'nhẹ mặt',
    'khô thoáng',
    'cảm giác trên da',
  ],
  safety: [
    'an toàn',
    'không độc hại',
    'không bpa',
    'chứng nhận',
    'kiểm định',
    'dịu nhẹ',
    'cho bé',
    'sơ sinh',
  ],
  quality: [
    'chất lượng',
    'chất liệu',
    'chắc chắn',
    'đường may',
    'hoàn thiện',
    'bền đẹp',
  ],
  ease_of_use: [
    'dễ dùng',
    'dễ sử dụng',
    'tiện lợi',
    'thao tác',
    'lắp đặt',
    'pha sữa',
    'dễ rửa',
  ],
  food_quality: [
    'món ăn',
    'đồ ăn',
    'đồ uống',
    'thức uống',
    'ngon',
    'đậm đà',
    'tươi ngon',
    'nêm nếm',
    'cà phê',
    'trà sữa',
  ],
  service_attitude: [
    'thái độ',
    'nhân viên',
    'phục vụ',
    'nhiệt tình',
    'thân thiện',
    'lễ phép',
    'chu đáo',
  ],
  hygiene: [
    'vệ sinh',
    'sạch sẽ',
    'an toàn thực phẩm',
    'bàn ghế sạch',
    'nhà vệ sinh',
    'bẩn',
  ],
  ambiance: [
    'không gian',
    'thoáng mát',
    'decor',
    'trang trí',
    'ấm cúng',
    'yên tĩnh',
    'ồn ào',
    'chỗ ngồi',
  ],
  room_quality: [
    'chất lượng phòng',
    'giường',
    'nệm',
    'điều hòa',
    'nước nóng',
    'cách âm',
    'nội thất',
    'tiện nghi',
  ],
  cleanliness: [
    'sạch sẽ',
    'dọn phòng',
    'ga giường',
    'khăn tắm',
    'mùi hôi',
    'bụi bẩn',
    'thơm tho',
  ],
  location: [
    'vị trí',
    'trung tâm',
    'gần biển',
    'đi lại',
    'thuận tiện',
    'chỗ đậu xe',
    'tìm đường',
  ],
  service: [
    'dịch vụ',
    'lễ tân',
    'check in',
    'check out',
    'hồ bơi',
    'ăn sáng',
    'tiện ích',
  ],
  build_quality: [
    'chất lượng xây dựng',
    'chống thấm',
    'cách âm',
    'tường nứt',
    'nứt tường',
    'thấm dột',
    'hoàn thiện',
  ],
  legal_progress: [
    'sổ hồng',
    'pháp lý',
    'tiến độ bàn giao',
    'bàn giao',
    'hđmb',
    'chậm tiến độ',
  ],
  amenities: [
    'tiện ích',
    'hồ bơi',
    'công viên',
    'không gian sống',
    'cây xanh',
    'chỗ đỗ xe',
    'hầm xe',
  ],
  management_ops: [
    'quản lý vận hành',
    'ban quản lý',
    'phí quản lý',
    'an ninh',
    'bảo vệ',
  ],
  legal_track_record: [
    'sổ hồng',
    'pháp lý',
    'ra sổ',
    'uy tín pháp lý',
    'giấy phép',
  ],
  delivery_timeliness: [
    'tiến độ',
    'đúng hẹn',
    'trễ hạn',
    'chậm bàn giao',
    'bàn giao đúng tiến độ',
  ],
  handover_quality: [
    'bàn giao',
    'nhà mẫu',
    'chất lượng bàn giao',
    'nội thất bàn giao',
    'nghiệm thu',
  ],
  transparency: [
    'minh bạch',
    'hợp đồng',
    'tài chính',
    'điều khoản',
    'chi phí ẩn',
  ],
  after_sales: [
    'hậu mãi',
    'bảo hành',
    'chăm sóc cư dân',
    'sửa chữa sau bàn giao',
  ],
  structural_quality: [
    'kết cấu',
    'chống thấm',
    'bê tông',
    'nứt',
    'lún',
    'thấm tường',
  ],
  schedule_adherence: [
    'tiến độ thi công',
    'đúng tiến độ',
    'cất nóc',
    'chậm thi công',
  ],
  safety_compliance: [
    'an toàn lao động',
    'công trường',
    'bụi bẩn',
    'môi trường',
    'hse',
  ],
  finishing_me: [
    'hoàn thiện',
    'cơ điện',
    'm&e',
    'ống nước',
    'hệ thống điện',
    'ốp lát',
  ],
  warranty: ['bảo hành công trình', 'bảo hành', 'khắc phục lỗi', 'sửa chữa'],
  security_hygiene: [
    'an ninh',
    'pccc',
    'phòng cháy',
    'vệ sinh',
    'cảnh quan',
    'bảo vệ',
  ],
  response_attitude: [
    'phản ánh',
    'xử lý nhanh',
    'thái độ',
    'ban quản lý',
    'hỗ trợ cư dân',
  ],
  financial_transparency: [
    'quỹ bảo trì',
    'thu chi',
    'minh bạch',
    'báo cáo tài chính',
    'công khai',
  ],
  consistency: [
    'đồng đều',
    'chi nhánh',
    'cơ sở nào cũng',
    'đồng nhất',
    'ổn định giữa các cơ sở',
    'chuẩn chuỗi',
  ],
  convenience: [
    'độ phủ',
    'tiện lợi',
    'nhiều chi nhánh',
    'dễ tìm',
    'gần nhà',
    'rộng khắp',
  ],
  digital_experience: [
    'app ngân hàng',
    'mobile banking',
    'chuyển khoản nhanh',
    'quét qr',
    'giao diện mượt',
    'ngân hàng số',
  ],
  fees_transparency: [
    'biểu phí',
    'minh bạch phí',
    'phí chuyển khoản',
    'phí duy trì',
    'phí ẩn',
    'miễn phí chuyển khoản',
  ],
  product_ecosystem: [
    'hệ sinh thái',
    'đa dạng sản phẩm',
    'thẻ tín dụng',
    'tiết kiệm online',
    'gói vay',
    'tích hợp ví',
  ],
  maintenance: [
    'thang máy',
    'bảo trì',
    'kỹ thuật',
    'máy phát điện',
    'hệ thống nước',
  ],
  interest_rate: ['lãi suất', 'tiền lãi', 'lãi kép', 'lãi cao', 'ưu đãi lãi'],
  rewards: ['hoàn tiền', 'cashback', 'tích điểm', 'đổi điểm', 'dặm bay'],
  reliability: [
    'uptime',
    'ổn định',
    'downtime',
    'mất mạng',
    'chập chờn',
    'độ tin cậy',
    'cam kết',
  ],
  uptime_reliability: [
    'uptime',
    'sla',
    'downtime',
    'datacenter',
    'tier 3',
    'sập nguồn',
    'chập chờn',
  ],
  support_quality: [
    'hỗ trợ kỹ thuật',
    'ticket',
    'livechat',
    'kỹ thuật viên',
    'phản hồi',
  ],
  pricing_value: ['giá gia hạn', 'gia hạn', 'giá cước', 'vcpu', 'chi phí'],
  security_features: [
    'ddos',
    'chống ddos',
    'backup',
    'sao lưu',
    'ipv6',
    'bảo mật',
    'firewall',
  ],
  network_speed: [
    'tốc độ mạng',
    'băng thông',
    'download',
    'upload',
    'độ trễ',
    'latency',
    'ping',
    'i speed',
  ],
  coverage_infrastructure: [
    'vùng phủ sóng',
    'phủ sóng',
    'cáp quang',
    'hạ tầng',
    'cáp biển',
    '4g',
    '5g',
  ],
  customer_service: [
    'lắp đặt',
    'bảo trì',
    'tổng đài',
    'khắc phục sự cố',
    'cskh',
  ],
  pricing_transparency: [
    'giá cước',
    'hợp đồng',
    'minh bạch',
    'phụ phí',
    'tăng giá',
  ],
  equipment_ecosystem: ['modem', 'router', 'wifi 6', 'mesh', 'esim', 'iptv'],
};

// Extra keywords scoped strictly to a single category, merged on top of
// CRITERION_KEYWORDS only for that category so existing categories stay
// byte-for-byte unchanged (DOS/Rate#1937).
const CATEGORY_CRITERION_EXTRA_KEYWORDS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  // Criteria added by DOS/Rate#2065, scoped so the shared tables stay as they are.
  tvs: {
    gaming: ['chơi game', 'game', 'ps5', 'xbox', 'vrr', 'độ trễ', 'input lag'],
  },
  // Criteria added/updated by DOS/Rate#2070 (criteria v8).
  'air-conditioners': {
    ease_of_use: ['lắp đặt', 'remote', 'điều khiển', 'vệ sinh lưới', 'app'],
    features: ['đảo gió', 'khử ẩm', 'hút ẩm', 'hẹn giờ', 'inverter'],
  },
  refrigerators: {
    ease_of_use: ['vệ sinh', 'bảng điều khiển', 'lấy đá', 'lấy nước'],
  },
  'washing-machines': {
    ease_of_use: [
      'chế độ giặt',
      'chương trình giặt',
      'bảng điều khiển',
      'cửa ngang',
    ],
  },
  'bank-savings': {
    interest_rate: ['lãi suất', 'tiền lãi', 'kỳ hạn', 'lãi gửi'],
    price: ['phí rút', 'rút trước hạn', 'số dư tối thiểu', 'phí duy trì'],
    ease_of_use: ['app ngân hàng', 'gửi online', 'mở sổ online', 'tất toán'],
    service_quality: ['nhân viên', 'tổng đài', 'tư vấn', 'quầy giao dịch'],
    safety: ['bảo hiểm tiền gửi', 'uy tín', 'bảo mật', 'xác thực'],
  },
  'internet-telecom': {
    speed: ['tốc độ mạng', 'băng thông', 'download', 'upload', 'ping'],
    reliability: ['ổn định', 'mất mạng', 'rớt mạng', 'chập chờn', 'đứt cáp'],
    price: ['giá cước', 'hóa đơn', 'tăng giá', 'cước tháng', 'phụ phí'],
    service_quality: [
      'kỹ thuật viên',
      'tổng đài',
      'hỗ trợ kỹ thuật',
      'sửa chữa',
    ],
    ease_of_use: ['lắp đặt', 'modem', 'router', 'phủ sóng', 'wifi'],
  },
  services: {
    reliability: ['hậu mãi', 'bảo hành', 'đúng cam kết', 'uy tín'],
  },
  cafes: {
    ambiance: ['wi fi', 'ổ cắm', 'chỗ ngồi', 'làm việc', 'yên tĩnh'],
    location: ['chỗ gửi xe', 'đậu xe', 'gần trung tâm', 'mặt tiền'],
  },
  hotels: {
    features: ['hồ bơi', 'phòng gym', 'ăn sáng', 'buffet', 'wifi'],
  },
  'dental-clinics': {
    service_quality: ['điều trị', 'tay nghề'],
    service_attitude: ['bác sĩ'],
    hygiene: ['vô trùng', 'khử trùng'],
    speed: ['đặt lịch', 'thời gian chờ', 'chờ lâu', 'đúng giờ'],
  },
  'gyms-fitness': {
    quality: ['máy tập', 'thiết bị', 'lớp tập'],
    service_attitude: ['huấn luyện viên'],
    ambiance: ['đông đúc', 'chờ máy', 'thoáng mát', 'điều hòa'],
  },
  'spas-aesthetics': {
    service_quality: [
      'liệu trình',
      'tay nghề',
      'chăm sóc da',
      'nặn mụn',
      'triệt lông',
    ],
    hygiene: ['vô trùng', 'khử trùng', 'dụng cụ sạch', 'khăn sạch'],
    service_attitude: ['chèo kéo', 'ép mua', 'tư vấn', 'upsell'],
    price: ['chi phí', 'minh bạch', 'phát sinh', 'bảng giá'],
    ambiance: ['thư giãn', 'tinh dầu', 'riêng tư'],
    speed: ['đúng giờ', 'chờ lâu', 'thời lượng', 'làm vội'],
  },
  'english-centers': {
    service_quality: ['giảng dạy', 'phát âm', 'lộ trình', 'phương pháp'],
    effectiveness: ['tiến bộ', 'ielts', 'toeic', 'đầu ra', 'giao tiếp tự tin'],
    service_attitude: [
      'giáo viên',
      'giảng viên',
      'trợ giảng',
      'bản ngữ',
      'tận tâm',
    ],
    quality: ['giáo trình', 'tài liệu', 'cơ sở vật chất', 'phòng học', 'sĩ số'],
    location: ['lịch học', 'ca học', 'cơ sở'],
    value: ['học phí', 'xứng đáng'],
  },
  'credit-cards': {
    rewards: ['hoàn tiền', 'cashback', 'tích điểm', 'đổi điểm', 'dặm bay'],
    features: ['ưu đãi', 'phòng chờ', 'bảo hiểm', 'miễn lãi', 'trả góp'],
    price: ['phí thường niên', 'lãi suất', 'phí chuyển đổi', 'phí rút tiền'],
    service_quality: ['tổng đài', 'khiếu nại', 'tra soát', 'hỗ trợ'],
    ease_of_use: [
      'ứng dụng',
      'app ngân hàng',
      'quản lý thẻ',
      'sao kê',
      'khóa thẻ',
    ],
  },
  supplements: {
    safety: [
      'tinh khiết',
      'kiểm định',
      'chính hãng',
      'kim loại nặng',
      'tạp chất',
    ],
  },
  'mother-baby': {
    comfort: ['êm ái', 'thoải mái', 'mềm mại', 'thoáng khí', 'dịu nhẹ'],
  },
  monitors: {
    // DOS/Rate#2065 criteria (criteria v7).
    color: [
      'màu sắc',
      'tương phản',
      'chuẩn màu',
      'độ phủ màu',
      'srgb',
      'dci p3',
    ],
    brightness: ['độ sáng', 'hdr', 'ngoài nắng', 'phản chiếu', 'chống chói'],
    response_time: [
      'tần số quét',
      '144hz',
      '165hz',
      '240hz',
      'phản hồi',
      'ghosting',
      'bóng mờ',
      'xé hình',
      'freesync',
      'g sync',
      'độ trễ',
      'input lag',
      'chơi game',
    ],
    display: [
      'tấm nền',
      'ips',
      'oled',
      'mini led',
      'độ phủ màu',
      'srgb',
      'dci p3',
      'hở sáng',
      'điểm chết',
      'chống chói',
    ],
    performance: [
      'tần số quét',
      '144hz',
      '165hz',
      '240hz',
      'phản hồi',
      'ghosting',
      'bóng mờ',
      'xé hình',
      'freesync',
      'g sync',
      'độ trễ',
    ],
    connectivity: ['displayport', 'type c', 'usb c', 'power delivery', 'hub'],
    design: ['chân đế', 'xoay dọc', 'nâng hạ', 'công thái học', 'vesa', 'viền'],
    value: ['tầm giá', 'bảo hành'],
  },
  cameras: {
    video: ['quay video', 'video', 'quay 4k', 'chống rung', 'slow motion'],
    camera: [
      'cảm biến',
      'full frame',
      'aps c',
      'thiếu sáng',
      'màu ảnh',
      'ibis',
      'dynamic range',
    ],
    performance: [
      'lấy nét',
      'autofocus',
      'bắt nét',
      'chụp liên tiếp',
      'quá nhiệt',
      'overheat',
    ],
    design: [
      'báng cầm',
      'cầm nắm',
      'gọn nhẹ',
      'thân máy',
      'chống thời tiết',
      'kính ngắm',
      'evf',
    ],
    battery: ['thời lượng pin', 'hao pin', 'sạc usb c'],
    value: ['tầm giá', 'xứng đáng'],
  },
  'vps-hosting': {
    performance: [
      'cpu',
      'chịu tải',
      'băng thông',
      'tốc độ mạng',
      'ping',
      'nvme',
      'ssd',
    ],
    reliability: ['uptime', 'ổn định', 'downtime', 'sập', 'đứt cáp'],
    price: ['giá gia hạn', 'giá cước', 'chi phí', 'minh bạch', 'khuyến mãi'],
    service_quality: ['hỗ trợ kỹ thuật', 'ticket', 'phản hồi', 'support'],
    features: [
      'bảo mật',
      'backup',
      'sao lưu',
      'snapshot',
      'firewall',
      'mở rộng',
    ],
    ease_of_use: ['bảng điều khiển', 'control panel', 'cpanel', 'triển khai'],
  },
  banks: {
    safety: ['bảo mật', 'smart otp', 'sinh trắc học', 'an toàn', 'uy tín'],
    service_quality: ['tổng đài', 'cskh', 'quầy giao dịch', 'nhân viên'],
  },
  'bank-branches': {
    service_quality: [
      'giao dịch viên',
      'tư vấn',
      'thái độ',
      'nhân viên quầy',
      'hướng dẫn',
      'hỗ trợ tại quầy',
    ],
    speed: [
      'thời gian chờ',
      'lấy số',
      'xếp hàng',
      'làm thủ tục',
      'giải ngân',
      'quầy giao dịch',
    ],
    convenience: [
      'atm',
      'cdm',
      'máy nộp tiền',
      'giữ xe',
      'chỗ gửi xe',
      'khu vực chờ',
    ],
    location: ['mặt tiền', 'dễ tìm', 'ngã tư', 'trung tâm'],
    transparency: [
      'bảo hiểm',
      'bán chéo',
      'biểu phí',
      'tư vấn rõ ràng',
      'chi phí phát sinh',
    ],
  },
  'hosting-providers': {
    uptime_reliability: ['uptime', 'sla', 'downtime', 'ổn định', 'tier 3'],
    performance: ['nvme', 'ssd', 'cpu', 'ttfb', 'tốc độ mạng', 'băng thông'],
    support_quality: ['ticket', 'hỗ trợ 24 7', 'trực kỹ thuật', 'livechat'],
    pricing_value: ['giá gia hạn', 'khuyến mãi', 'đáng tiền', 'vcpu'],
    security_features: ['ddos', 'backup', 'snapshot', 'ipv6', 'tls'],
  },
  'telecom-providers': {
    network_speed: [
      'download',
      'upload',
      'ping',
      'latency',
      'vnnic',
      'tốc độ mạng',
    ],
    coverage_infrastructure: [
      'cáp quang',
      'cáp biển',
      'phủ sóng',
      'sóng 5g',
      'hạ tầng',
    ],
    customer_service: ['lắp đặt', 'bảo trì', 'tổng đài', 'kỹ thuật viên'],
    pricing_transparency: ['cước tháng', 'hợp đồng', 'cam kết', 'phụ phí'],
    equipment_ecosystem: ['modem', 'wifi 6', 'mesh', 'iptv', 'esim'],
  },
  'hospitals-clinics': {
    service_quality: [
      'bác sĩ',
      'chẩn đoán',
      'chuyên môn',
      'điều trị',
      'khám bệnh',
      'tận tâm',
    ],
    hygiene: [
      'sạch sẽ',
      'phòng bệnh',
      'vô trùng',
      'máy móc',
      'thiết bị y tế',
      'cơ sở vật chất',
    ],
    speed: [
      'chờ lâu',
      'lấy số',
      'xếp hàng',
      'đặt lịch',
      'thủ tục',
      'trả kết quả',
    ],
    service_attitude: [
      'điều dưỡng',
      'y tá',
      'lễ tân',
      'nhiệt tình',
      'cáu gắt',
      'hướng dẫn',
    ],
    transparency: [
      'viện phí',
      'bảo hiểm y tế',
      'bhyt',
      'bảng giá',
      'minh bạch',
      'phát sinh',
    ],
  },
  schools: {
    service_quality: [
      'giáo viên',
      'thầy cô',
      'giảng viên',
      'giảng dạy',
      'chuyên môn',
      'tận tâm',
    ],
    quality: [
      'cơ sở vật chất',
      'phòng học',
      'sân chơi',
      'thư viện',
      'bán trú',
      'căn tin',
    ],
    service_attitude: [
      'nhà trường',
      'ban giám hiệu',
      'phụ huynh',
      'chăm sóc học sinh',
      'trao đổi',
    ],
    effectiveness: [
      'chương trình học',
      'đầu ra',
      'tiến bộ',
      'tốt nghiệp',
      'song ngữ',
      'quốc tế',
    ],
    value: ['học phí', 'phụ phí', 'đáng tiền', 'học bổng', 'chi phí'],
  },
};

const CRITERION_KEYWORDS_MAP: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries(CRITERION_KEYWORDS)
);

const CATEGORY_CRITERION_EXTRA_KEYWORDS_MAP: ReadonlyMap<
  string,
  ReadonlyMap<string, readonly string[]>
> = new Map(
  Object.entries(CATEGORY_CRITERION_EXTRA_KEYWORDS).map(([slug, extras]) => [
    slug,
    new Map(Object.entries(extras)),
  ])
);

/**
 * Whether a keyword's words appear in a line's words, in order. A line typed
 * without any diacritics ("pin trau, sac nhanh") matches the plain keyword;
 * a line with diacritics matches only as written, so "cảm" (cảm ứng) is not
 * "cam" and "do" (because) is not "đo".
 */
function containsKeyword(
  words: readonly string[],
  keyword: string,
  plainLine: boolean
): boolean {
  const wanted = (plainLine ? plainWord(keyword) : keyword).split(SPACE);
  for (let start = 0; start + wanted.length <= words.length; start += 1) {
    if (wanted.every((want, offset) => words[start + offset] === want))
      return true;
  }
  return false;
}

/** Matched normalized keyword phrases for a criterion. */
function matchedKeywords(
  words: readonly string[],
  keywords: readonly string[],
  plainLine: boolean
): string[] {
  const out: string[] = [];
  for (const kw of keywords) {
    if (containsKeyword(words, kw, plainLine)) {
      out.push(plainLine ? plainWord(kw) : kw);
    }
  }
  return out;
}

/**
 * The criterion a line belongs to in a category: its own key when the
 * category has it, otherwise the criterion whose keywords it mentions most
 * (dropping shorter phrases nested inside a longer matched phrase across the
 * category, ties go to the category's order), otherwise null ("Chung").
 */
export function assignPointCriterion(
  categorySlug: string | null | undefined,
  criterionKey: string | null,
  body: string,
  criteriaVersion?: number | null
): string | null {
  const safeSlug =
    isString(categorySlug) &&
    categorySlug.length <= MAX_KEY_LENGTH &&
    !hasLoneSurrogate(categorySlug)
      ? categorySlug
      : undefined;
  const safeVersion = isPositiveInteger(criteriaVersion)
    ? criteriaVersion
    : undefined;
  const criteria = getRatingCriteria(safeSlug, safeVersion);
  const safeCriterionKeys: string[] = [];
  forEachDenseOwnElement(criteria, MAX_TOKENS, (item) => {
    const keyRes = safeGetOwn(item, 'key');
    if (!keyRes.ok) return;
    const key = keyRes.value;
    if (
      isString(key) &&
      key.length > 0 &&
      key.length <= MAX_KEY_LENGTH &&
      !UNSAFE_KEYS.has(key)
    ) {
      appendItem(safeCriterionKeys, key);
    }
  });
  const safeCriterionKey =
    isString(criterionKey) &&
    criterionKey.length > 0 &&
    criterionKey.length <= MAX_KEY_LENGTH &&
    !UNSAFE_KEYS.has(criterionKey) &&
    !hasLoneSurrogate(criterionKey)
      ? criterionKey
      : null;
  if (safeCriterionKey !== null && safeCriterionKeys.includes(safeCriterionKey))
    return safeCriterionKey;
  if (!isString(body)) return null;
  const boundedBody = clipCodePoints(body, MAX_POINT_TEXT_LENGTH);
  const compared = comparablePoint(stripLoneSurrogates(boundedBody));
  if (compared.length === 0) return null;
  const categoryExtras =
    safeSlug !== undefined
      ? CATEGORY_CRITERION_EXTRA_KEYWORDS_MAP.get(safeSlug)
      : undefined;
  const words = compared.split(SPACE);
  const plainLine = words.every((word) => word === plainWord(word));
  const perCriterion = safeCriterionKeys.map((key) => {
    const base = CRITERION_KEYWORDS_MAP.get(key) ?? [];
    const extra = categoryExtras?.get(key) ?? [];
    const keywords = extra.length > 0 ? [...base, ...extra] : base;
    return {
      key,
      matched: matchedKeywords(words, keywords, plainLine),
    };
  });
  const allMatched = perCriterion.flatMap((entry) => entry.matched);
  let best: string | null = null;
  let bestHits = 0;
  for (const entry of perCriterion) {
    const hits = entry.matched.filter(
      (kw) =>
        !allMatched.some(
          (other) => other !== kw && ` ${other} `.includes(` ${kw} `)
        )
    ).length;
    if (hits > bestHits) {
      best = entry.key;
      bestHits = hits;
    }
  }
  return best;
}

/** A weight after decay: half per POINT_HALF_LIFE_MS of age, capped. */
export function decayedWeight(
  weight: number,
  writtenAt: Date,
  now: Date
): number {
  if (!isPositiveFiniteNumber(weight)) return 0;
  const writtenAtMs = safeDateMs(writtenAt);
  const nowMs = safeDateMs(now);
  if (writtenAtMs === null || nowMs === null) return 0;
  const age = Math.max(0, nowMs - writtenAtMs);
  const result =
    Math.min(weight, POINT_WEIGHT_CAP) * 0.5 ** (age / POINT_HALF_LIFE_MS);
  return Number.isFinite(result) && result > 0 ? result : 0;
}

interface Line {
  id: string;
  reviewId: string;
  /** The writer id, trimmed. */
  writer: string;
  kind: PointKind;
  criterionKey: string | null;
  /** Trimmed, lone-surrogate-free body text. */
  body: string;
  weight: number;
  isExpert: boolean;
  isAi: boolean;
  tokens: string[];
  form: string;
  writtenAt: Date;
}

function parseWrittenAt(value: unknown): Date | null {
  const dateMs = safeDateMs(value);
  if (dateMs !== null) {
    return new Date(dateMs);
  }
  if (typeof value === 'string') {
    if (value.length > MAX_DATE_STRING_LENGTH || hasLoneSurrogate(value)) {
      return null;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  return null;
}

/**
 * Two lines that say opposite things: one negates a word the other states
 * ("không_bị" against "bị"), however many other words they share.
 */
function contradicts(a: readonly string[], b: readonly string[]): boolean {
  const negates = (from: readonly string[], to: Set<string>): boolean =>
    from.some(
      (token) =>
        token.startsWith(NEGATED) && to.has(token.slice(NEGATED.length))
    );
  return negates(a, new Set(b)) || negates(b, new Set(a));
}

/** Single-word keywords: a word that names an aspect ("nóng", "lag"). */
const ASPECT_WORDS: ReadonlySet<string> = new Set(
  Object.values(CRITERION_KEYWORDS)
    .flat()
    .filter((keyword) => !keyword.includes(SPACE))
);

/**
 * Two lines that state different facts while sharing most words: each names
 * an aspect the other does not ("máy nóng khi chơi game" against "máy lag
 * khi chơi game"), or their numbers differ ("1 ngày" against "2 ngày").
 */
function differentClaims(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  const only = (
    from: Set<string>,
    to: Set<string>,
    test: (word: string) => boolean
  ): boolean => [...from].some((word) => test(word) && !to.has(word));
  const isAspect = (word: string): boolean => ASPECT_WORDS.has(word);
  const isNumber = (word: string): boolean => /^\p{N}+$/u.test(word);
  return (
    (only(left, right, isAspect) && only(right, left, isAspect)) ||
    only(left, right, isNumber) ||
    only(right, left, isNumber)
  );
}

/**
 * How well a line matches a cluster's first line: 0 when they contradict or
 * state different facts; at least POINT_CLUSTER_OVERLAP when every word of
 * the shorter one (two words or more) is in the longer one ("pin trâu" in
 * "pin trâu dùng cả ngày"); otherwise their word overlap.
 */
function matchScore(a: readonly string[], b: readonly string[]): number {
  if (contradicts(a, b) || differentClaims(a, b)) return 0;
  const overlap = wordOverlap(a, b);
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  const inside = new Set(longer);
  const contained =
    new Set(shorter).size >= 2 && shorter.every((word) => inside.has(word));
  return contained ? Math.max(overlap, POINT_CLUSTER_OVERLAP) : overlap;
}

/**
 * The lines that may count: a writer, a finite positive weight, a date, a
 * length rate.review_points allows, words in it, and not a dodge.
 */
function countedLines(
  categorySlug: string | null | undefined,
  lines: readonly PointLine[],
  nowMs: number,
  hideAiLines: boolean
): Line[] {
  const counted: Line[] = [];
  const seen = new Set<string>();
  forEachDenseOwnElement(lines, MAX_LINES, (raw) => {
    if (!isPlainRecord(raw)) return;

    const idRes = safeGetOwn(raw, 'id');
    if (!idRes.ok || typeof idRes.value !== 'string') return;
    const id = idRes.value;
    if (
      id.length > MAX_ID_LENGTH ||
      id.trim().length === 0 ||
      hasLoneSurrogate(id)
    ) {
      return;
    }

    // A line read twice counts once.
    if (seen.has(id)) return;
    seen.add(id);

    const reviewIdRes = safeGetOwn(raw, 'reviewId');
    if (!reviewIdRes.ok || typeof reviewIdRes.value !== 'string') return;
    const reviewId = reviewIdRes.value;
    if (
      reviewId.length > MAX_ID_LENGTH ||
      reviewId.trim().length === 0 ||
      hasLoneSurrogate(reviewId)
    ) {
      return;
    }

    const methodRes = safeGetOwn(raw, 'method');
    if (!methodRes.ok) return;
    const isAi = methodRes.value === AI_METHOD;
    if (hideAiLines && isAi) return;

    const kindRes = safeGetOwn(raw, 'kind');
    if (!kindRes.ok || (kindRes.value !== 'pro' && kindRes.value !== 'con')) {
      return;
    }
    const kind: PointKind = kindRes.value;

    const weightRes = safeGetOwn(raw, 'weight');
    if (
      !weightRes.ok ||
      typeof weightRes.value !== 'number' ||
      !Number.isFinite(weightRes.value) ||
      weightRes.value <= 0
    ) {
      return;
    }
    const weight = weightRes.value;

    const writerIdRes = safeGetOwn(raw, 'writerId');
    if (
      !writerIdRes.ok ||
      typeof writerIdRes.value !== 'string' ||
      writerIdRes.value.length > MAX_ID_LENGTH ||
      hasLoneSurrogate(writerIdRes.value)
    ) {
      return;
    }
    const writer = writerIdRes.value.trim();
    if (!writer) return;

    const writtenAtRes = safeGetOwn(raw, 'writtenAt');
    if (!writtenAtRes.ok) return;
    const dated = parseWrittenAt(writtenAtRes.value);
    if (dated === null) return;
    // A future date is now: it neither escapes decay nor keeps a point fresh.
    const writtenAt = dated.getTime() > nowMs ? new Date(nowMs) : dated;

    const bodyRes = safeGetOwn(raw, 'body');
    if (
      !bodyRes.ok ||
      typeof bodyRes.value !== 'string' ||
      bodyRes.value.length > MAX_POINT_BODY_INPUT_LENGTH
    ) {
      return;
    }
    const body = stripLoneSurrogates(bodyRes.value).trim();
    const length = [...body.normalize('NFKC')].length;
    if (length < REVIEW_POINT_MIN || length > REVIEW_POINT_MAX) return;
    if (!hasContent(body)) return;
    if (kind === 'con' && isEvasiveCon(body)) return;
    const tokens = pointTokens(body);
    if (tokens.length === 0) return;

    const isExpertRes = safeGetOwn(raw, 'isExpert');
    if (!isExpertRes.ok) return;
    const isExpert = isExpertRes.value === true;

    const criterionKeyRes = safeGetOwn(raw, 'criterionKey');
    if (!criterionKeyRes.ok) return;
    const rawCriterionKey =
      typeof criterionKeyRes.value === 'string' ? criterionKeyRes.value : null;

    const criteriaVersionRes = safeGetOwn(raw, 'criteriaVersion');
    if (!criteriaVersionRes.ok) return;
    const rawCriteriaVersion =
      typeof criteriaVersionRes.value === 'number' &&
      Number.isInteger(criteriaVersionRes.value) &&
      criteriaVersionRes.value > 0
        ? criteriaVersionRes.value
        : undefined;

    appendItem(counted, {
      id,
      reviewId,
      writer,
      kind,
      criterionKey: assignPointCriterion(
        categorySlug,
        rawCriterionKey,
        body,
        rawCriteriaVersion
      ),
      body,
      weight,
      isExpert,
      isAi,
      tokens,
      form: tokens.join(SPACE),
      writtenAt,
    });
  });
  // Oldest first, so a cluster's key and leader do not depend on read order.
  return counted.sort(
    (a, b) =>
      a.writtenAt.getTime() - b.writtenAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/**
 * Greedy clustering within one criterion and kind: a line joins the cluster
 * whose first line it overlaps most, at POINT_CLUSTER_OVERLAP or more, or
 * starts a new one. Comparing with the first line, not any member, keeps a
 * chain of small steps from joining two different points.
 */
function clusterLines(lines: readonly Line[]): Line[][] {
  const clusters: Line[][] = [];
  for (const line of lines) {
    let best: Line[] | undefined;
    let bestOverlap = POINT_CLUSTER_OVERLAP;
    for (const cluster of clusters) {
      const leader = cluster[0]!;
      if (
        leader.criterionKey !== line.criterionKey ||
        leader.kind !== line.kind
      )
        continue;
      const overlap = matchScore(leader.tokens, line.tokens);
      if (overlap >= bestOverlap && (!best || overlap > bestOverlap)) {
        best = cluster;
        bestOverlap = overlap;
      }
    }
    if (best) best.push(line);
    else clusters.push([line]);
  }
  return clusters;
}

/** The label: the form most writers used, in its first writer's words. */
function clusterLabel(lines: readonly Line[]): string {
  // The writers' own words when the cluster has any; AI lines label a
  // cluster only of AI lines (DOS/Rate#1531).
  const written = lines.filter((line) => !line.isAi);
  const source = written.length > 0 ? written : lines;
  const forms = new Map<string, { writers: Set<string>; first: Line }>();
  for (const line of source) {
    const entry = forms.get(line.form);
    if (entry) entry.writers.add(line.writer);
    else
      forms.set(line.form, {
        writers: new Set([line.writer]),
        first: line,
      });
  }
  let best: { writers: Set<string>; first: Line } | undefined;
  for (const entry of forms.values())
    if (!best || entry.writers.size > best.writers.size) best = entry;
  return best!.first.body.replace(/\s+/g, ' ');
}

// A constant, because the rules import check reads a quote on an export
// line as a module path.
const AI_METHOD = 'ai';

/**
 * What a line adds for its writer: its decayed weight, or for an AI line
 * POINT_AI_WEIGHT_SHARE of that weight capped at POINT_WRITER_SHARE_CAP.
 */
function lineSupport(line: Line, safeNow: Date): number {
  const weight = decayedWeight(line.weight, line.writtenAt, safeNow);
  return line.isAi
    ? POINT_AI_WEIGHT_SHARE * Math.min(weight, POINT_WRITER_SHARE_CAP)
    : weight;
}

function summarise(
  lines: readonly Line[],
  safeNow: Date,
  nowMs: number
): PointCluster {
  const leader = lines[0]!;
  // Each writer counts once, with their strongest line in the cluster.
  const writers = new Map<string, number>();
  // Writers with a line of their own; the rest are AI-only.
  const ownWords = new Set<string>();
  let hasExpert = false;
  for (const line of lines) {
    if (!line.isAi) ownWords.add(line.writer);
    const weight = lineSupport(line, safeNow);
    writers.set(line.writer, Math.max(writers.get(line.writer) ?? 0, weight));
    // An expert counts while their line is fresh: an old expert line does not
    // lift a new single writer's point (design 5.3). An AI line is never an
    // expert's own words.
    if (
      line.isExpert &&
      !line.isAi &&
      nowMs - line.writtenAt.getTime() <= POINT_SILENT_MS
    )
      hasExpert = true;
  }
  let rawSupport = 0;
  let shownSupport = 0;
  for (const weight of writers.values()) {
    rawSupport += weight;
    shownSupport += Math.min(weight, POINT_WRITER_SHARE_CAP);
  }
  const rawRounded = Math.round(rawSupport * 100) / 100;
  const support =
    Number.isFinite(rawRounded) && rawRounded > 0 ? rawRounded : 0;
  const firstSeen = leader.writtenAt;
  const lastSeen = lines[lines.length - 1]!.writtenAt;
  const fresh = nowMs - lastSeen.getTime() <= POINT_SILENT_MS;
  const passes =
    (writers.size >= POINT_MIN_WRITERS && shownSupport >= POINT_MIN_SUPPORT) ||
    hasExpert;
  const lineIds: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    appendItem(lineIds, lines[i]!.id);
  }
  return {
    key: `${leader.criterionKey ?? GENERAL_POINTS}:${leader.kind}:${leader.id}`,
    criterionKey: leader.criterionKey,
    kind: leader.kind,
    label: clusterLabel(lines),
    support,
    reviewerCount: writers.size,
    aiReviewerCount: writers.size - ownWords.size,
    hasExpert,
    firstSeen,
    lastSeen,
    lineIds,
    visible: passes && fresh,
  };
}

/**
 * Display order: a point with at least one writer's own line before an
 * AI-only one (DOS/Rate#1531), then more support, more writers, an expert,
 * then newer. AI-only points stay eligible below them.
 */
function byRank(a: PointCluster, b: PointCluster): number {
  return (
    Number(hasOwnWords(b)) - Number(hasOwnWords(a)) ||
    b.support - a.support ||
    b.reviewerCount - a.reviewerCount ||
    Number(b.hasExpert) - Number(a.hasExpert) ||
    b.lastSeen.getTime() - a.lastSeen.getTime() ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

function hasOwnWords(cluster: PointCluster): boolean {
  return cluster.reviewerCount > cluster.aiReviewerCount;
}

function sides(clusters: readonly PointCluster[], max: number): PointSides {
  const pros: PointCluster[] = [];
  const cons: PointCluster[] = [];
  for (let i = 0; i < clusters.length; i += 1) {
    const cl = clusters[i]!;
    if (cl.kind === 'pro' && pros.length < max) {
      appendItem(pros, cl);
    } else if (cl.kind === 'con' && cons.length < max) {
      appendItem(cons, cl);
    }
  }
  return { pros, cons };
}

/** Reviews counted only through AI lines. */
function aiOnlyReviews(lines: readonly Line[]): number {
  const own = new Set<string>();
  const ai = new Set<string>();
  for (const line of lines) (line.isAi ? ai : own).add(line.reviewId);
  let count = 0;
  for (const reviewId of ai) if (!own.has(reviewId)) count += 1;
  return count;
}

function emptyProductPoints(updatedAt: Date): ProductPoints {
  return {
    clusters: [],
    byCriterion: Object.create(null) as Record<string, PointSides>,
    summary: { pros: [], cons: [] },
    reviewCount: 0,
    aiReviewCount: 0,
    updatedAt,
  };
}

/**
 * A product's pros and cons from its review lines (design 5.1 and 5.3):
 * lines of gated reviews (weight 0), dodging cons and lines with no words
 * are left out; the rest are clustered per criterion and kind, counted once
 * per writer and shown under D9. Lines AI extracted count at
 * POINT_AI_WEIGHT_SHARE, or not at all with `hideAiLines`. `now` is the run's
 * clock, so a run is repeatable.
 */
export function aggregateProductPoints(
  categorySlug: string | null | undefined,
  lines: readonly PointLine[],
  now: Date,
  options: ProductPointsOptions = {}
): ProductPoints {
  const nowMs = safeDateMs(now);
  if (nowMs === null) return emptyProductPoints(new Date(Number.NaN));
  const safeNow = new Date(nowMs);
  let hideAiLines = false;
  if (isPlainRecord(options)) {
    const hideRes = safeGetOwn(options, 'hideAiLines');
    if (hideRes.ok && hideRes.value === true) hideAiLines = true;
  }
  const counted = countedLines(categorySlug, lines, nowMs, hideAiLines);
  const clusters = clusterLines(counted)
    .map((cluster) => summarise(cluster, safeNow, nowMs))
    .sort(byRank);
  const shown = clusters.filter((cl) => cl.visible);
  const byCriterion: Record<string, PointSides> = Object.create(null) as Record<
    string,
    PointSides
  >;
  for (const key of new Set(
    shown.map((cl) => cl.criterionKey ?? GENERAL_POINTS)
  )) {
    if (UNSAFE_KEYS.has(key)) continue;
    setOwnProperty(
      byCriterion,
      key,
      sides(
        shown.filter((cl) => (cl.criterionKey ?? GENERAL_POINTS) === key),
        PRODUCT_CRITERION_POINTS_MAX
      )
    );
  }
  // Each side has its own five places, so a passing con is always kept in
  // the summary however many pros pass (design 5.1, "luôn giữ nhược điểm").
  const summary = sides(shown, PRODUCT_POINTS_MAX);
  return {
    clusters,
    byCriterion,
    summary,
    reviewCount: new Set(counted.map((line) => line.reviewId)).size,
    aiReviewCount: aiOnlyReviews(counted),
    updatedAt: now,
  };
}

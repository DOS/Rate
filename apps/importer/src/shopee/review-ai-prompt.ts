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
  REVIEW_POINT_MAX,
  REVIEW_POINT_MIN,
} from '@repo/shared-data/rules';

/** Bump on any change to the instructions, examples or schema (design 4). */
export const REVIEW_AI_PROMPT_VERSION = 'v1';
export {
  RATING_CRITERIA_VERSION,
  RATING_CRITERIA_V2_VERSION,
  RATING_CRITERIA_V3_VERSION,
  RATING_CRITERIA_V4_VERSION,
  RATING_CRITERIA_V5_VERSION,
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
export const REVIEW_AI_MODELS = {
  dos: { input: 0.25, output: 1.5, monthlyCapUsd: 5 },
  'qwen3.8-max': { input: 2, output: 6, monthlyCapUsd: 15 },
} as const;
export type ReviewAiModel = keyof typeof REVIEW_AI_MODELS;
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
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REVIEW_AI_MODELS, value);
}

/** Categories the job extracts for: a criteria list, and not services (design 1). */
export function aiCategoryOpen(slug: string | null | undefined): slug is string {
  return (
    typeof slug === 'string' &&
    slug !== 'services' &&
    slug !== 'bank-savings' &&
    slug !== 'internet-telecom' &&
    slug !== 'credit-cards' &&
    slug !== 'vps-hosting' &&
    slug !== 'real-estate-projects' &&
    slug !== 'real-estate-developers' &&
    slug !== 'real-estate-contractors' &&
    slug !== 'property-management' &&
    slug !== 'chains' &&
    hasRatingCriteria(slug)
  );
}

/** The text hash the writer compares: sha256 hex of the comment in NFC. */
export function reviewTextHash(text: string): string {
  return createHash('sha256').update(text.normalize('NFC'), 'utf8').digest('hex');
}

// Pictographs and flag letters, then the joiners and selectors they leave behind.
const EMOJI = /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|\u{FE0F}|\u{200D}|\u{20E3}/gu;

/** The text without emoji, a character repeated three times or more kept once. */
export function substantiveText(text: string): string {
  return text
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
  if (VI_LETTERS.test(text)) return 'vi';
  // Letters outside Latin (Chinese, Thai...): another language.
  if (/[^\p{Script=Latin}\p{N}\p{P}\p{S}\p{Z}\s]/u.test(text.replace(EMOJI, ''))) return null;
  if (VI_WORDS.test(text)) return 'vi';
  if (EN_WORDS.test(text)) return 'en';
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
  cafes: {
    ambiance: 'không gian, Wi-Fi, ổ cắm điện, chỗ ngồi làm việc hay trò chuyện, độ yên tĩnh',
    location: 'vị trí quán, chỗ gửi xe, sự thuận tiện đi lại',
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
};

function criterionHint(categorySlug: string, key: string): string | undefined {
  const own = Object.prototype.hasOwnProperty.call(CATEGORY_CRITERION_HINTS, categorySlug)
    ? CATEGORY_CRITERION_HINTS[categorySlug]
    : undefined;
  if (own && Object.prototype.hasOwnProperty.call(own, key)) return own[key];
  return Object.prototype.hasOwnProperty.call(CRITERION_HINTS, key)
    ? CRITERION_HINTS[key]
    : undefined;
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
]);
const E3_RETAIL_CATEGORY_SLUGS = new Set(['supplements', 'cosmetics', 'mother-baby']);

const PLACE_EXAMPLES = `Ví dụ (minh hoạ, không phải review thật):
Review ref 1: "món phở đậm đà, nước dùng ngọt thanh, nhưng quán hơi chật và nhân viên lên món chậm"
Kết quả: {"ref": 1, "points": [
  {"kind": "pro", "criterion_key": "food_quality", "body": "Món ăn đậm đà, nước dùng ngon", "evidence": "món phở đậm đà, nước dùng ngọt thanh"},
  {"kind": "con", "criterion_key": "ambiance", "body": "Không gian quán hơi chật", "evidence": "quán hơi chật"},
  {"kind": "con", "criterion_key": "service_attitude", "body": "Nhân viên lên món chậm", "evidence": "nhân viên lên món chậm"}]}
Review ref 2: "sẽ quay lại ủng hộ quán dài dài nha mọi người ơi"
Kết quả: {"ref": 2, "points": []}
Review ref 3: "phòng sạch sẽ, gần trung tâm tiện đi lại, nhưng cách âm hơi kém nên tối nghe tiếng xe"
Kết quả: {"ref": 3, "points": [
  {"kind": "pro", "criterion_key": "cleanliness", "body": "Phòng nghỉ sạch sẽ", "evidence": "phòng sạch sẽ"},
  {"kind": "pro", "criterion_key": "location", "body": "Vị trí gần trung tâm, tiện đi lại", "evidence": "gần trung tâm tiện đi lại"},
  {"kind": "con", "criterion_key": "room_quality", "body": "Phòng cách âm chưa tốt", "evidence": "cách âm hơi kém"}]}`;

/**
 * Per-category place examples for Wave E5 so every example only uses valid criterion keys
 * for its own category, while existing Wave E4 place prompts stay byte-for-byte unchanged.
 */
const PLACE_EXAMPLES_BY_CATEGORY: Readonly<Record<string, string>> = {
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

/** The cached instruction block of a category (design 2.1). */
export function reviewAiInstructions(categorySlug: string): string {
  const criteria = getRatingCriteria(categorySlug)
    .map(c => {
      const hint = criterionHint(categorySlug, c.key);
      return `- ${c.key}: ${c.label.vi}${hint ? ` (${hint})` : ''}`;
    })
    .join('\n');
  if (PLACE_CATEGORY_SLUGS.has(categorySlug)) {
    const placeExamples = Object.prototype.hasOwnProperty.call(
      PLACE_EXAMPLES_BY_CATEGORY,
      categorySlug
    )
      ? PLACE_EXAMPLES_BY_CATEGORY[categorySlug]!
      : PLACE_EXAMPLES;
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
  const categoryCriteria = getRatingCriteria(categorySlug);
  const hasPackagingCriterion = categoryCriteria.some(c => c.key === 'packaging');
  const rule6 =
    E3_RETAIL_CATEGORY_SLUGS.has(categorySlug) && hasPackagingCriterion
      ? '6. Bỏ qua chuyện giao hàng của đơn vị vận chuyển, người bán, khuyến mãi, quà tặng, xu (chỉ xét bao bì của chính sản phẩm nếu thuộc tiêu chí packaging).'
      : '6. Bỏ qua chuyện giao hàng, đóng gói, người bán, khuyến mãi, quà tặng, xu.';
  const examples = categorySlug === 'monitors' ? MONITOR_EXAMPLES : EXAMPLES;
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
  return `Các review cần đọc (JSON):\n${JSON.stringify(
    reviews.map(r => ({ ref: r.ref, text: r.text.normalize('NFC') }))
  )}`;
}

/** The structured output schema of a category: criterion_key limited to its keys. */
export function reviewAiOutputSchema(categorySlug: string): Record<string, unknown> {
  const keys = getRatingCriteria(categorySlug).map(c => c.key);
  return {
    type: 'object',
    properties: {
      reviews: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            ref: { type: 'integer' },
            points: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['pro', 'con'] },
                  criterion_key: { anyOf: [{ type: 'string', enum: keys }, { type: 'null' }] },
                  body: { type: 'string' },
                  evidence: { type: 'string' },
                },
                required: ['kind', 'criterion_key', 'body', 'evidence'],
                additionalProperties: false,
              },
            },
          },
          required: ['ref', 'points'],
          additionalProperties: false,
        },
      },
    },
    required: ['reviews'],
    additionalProperties: false,
  };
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
  return comparablePoint(storedPoint(text));
}

/** The same without diacritics (đ as d): the fallback for unaccented reviews. */
export function unaccentedForm(text: string): string {
  return evidenceForm(text)
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/gu, 'd')
    .normalize('NFC');
}

/** Where an evidence quote is found in its own review, or null (design 7.2). */
export function evidenceMatch(review: string, evidence: string): 'exact' | 'unaccented' | null {
  const quote = evidenceForm(evidence);
  // Two words in the compared form, as the writer counts them ("đẹp :)" is one).
  if (!quote.includes(' ')) return null;
  if (evidenceForm(review).includes(quote)) return 'exact';
  if (unaccentedForm(review).includes(unaccentedForm(evidence))) return 'unaccented';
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
  const keys = new Set<string>(getRatingCriteria(categorySlug, criteriaVersion).map(c => c.key));
  const points: AiPoint[] = [];
  const seen = new Set<string>();
  const perKind = { pro: 0, con: 0 };
  for (const item of Array.isArray(raw) ? raw : []) {
    const line = item as Record<string, unknown> | null;
    if (
      !line ||
      typeof line !== 'object' ||
      (line.kind !== 'pro' && line.kind !== 'con') ||
      typeof line.body !== 'string' ||
      typeof line.evidence !== 'string' ||
      (line.criterion_key !== null && typeof line.criterion_key !== 'string')
    ) {
      rejected.shape += 1;
      continue;
    }
    const kind = line.kind;
    const key = line.criterion_key as string | null;
    if (key !== null && !keys.has(key)) {
      rejected.criterion += 1;
      continue;
    }
    const body = storedPoint(line.body);
    const length = [...body].length;
    if (length < REVIEW_POINT_MIN || length > REVIEW_POINT_MAX || !hasContent(body)) {
      rejected.length += 1;
      continue;
    }
    if (kind === 'con' && isEvasiveCon(body)) {
      rejected.evasive += 1;
      continue;
    }
    const evidence = storedPoint(line.evidence);
    const match = [...evidence].length <= EVIDENCE_MAX ? evidenceMatch(reviewText, evidence) : null;
    if (match === null) {
      rejected.evidence += 1;
      continue;
    }
    const compared = comparablePoint(body);
    if (seen.has(compared)) {
      rejected.duplicate += 1;
      continue;
    }
    if (perKind[kind] >= AI_POINTS_PER_KIND) {
      rejected.too_many += 1;
      continue;
    }
    seen.add(compared);
    perKind[kind] += 1;
    points.push({ kind, criterion_key: key, body, evidence, match });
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
  if (!isReviewAiModel(model)) return 0;
  const price = REVIEW_AI_MODELS[model];
  const mTokens = (v: number | null | undefined) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v / 1_000_000 : 0;
  const usd =
    (mTokens(usage.input_tokens) * price.input +
      mTokens(usage.cache_read_input_tokens) * price.input * CACHE_READ_FACTOR +
      mTokens(usage.cache_creation_input_tokens) * price.input * CACHE_WRITE_FACTOR +
      mTokens(usage.output_tokens) * price.output) *
    BATCH_DISCOUNT;
  return Number.isFinite(usd) ? usd : Number.POSITIVE_INFINITY;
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
  let total = 0;
  for (const r of requests) {
    const instructionTokens = Math.ceil(r.instructions.length / 2);
    const messageTokens = Math.ceil(r.message.length / 2);
    total += batchCostUsd(model, {
      input_tokens: messageTokens,
      cache_creation_input_tokens: instructionTokens,
      output_tokens: REQUEST_MAX_TOKENS,
    });
  }
  return Math.ceil(total * 10_000) / 10_000;
}

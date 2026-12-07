import type { SpecGroupKey } from '@repo/shared-data/rules';
import {
  collapseWhitespace,
  formatPriceVnd,
  localizeMeasuredDecimals,
} from './locale-format';
import { isVietnamese } from './content-lang';
import { applyRecurringViToEn, stripSourceMarkup } from './key-spec-text';
import { localizeCsSpecText } from './spec-localizer-cs';
import { type RateLocale, normalizeRateLocale } from './rate-i18n';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LEADING_DIGITS_RE = /^\d+/;
const LOWERCASE_ASCII_WORD_RE = /^[a-z]{2,}$/;
const UNICODE_LETTERS_GLOBAL_RE = /\p{L}+/gu;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const WHITESPACE_GLOBAL_RE = /\s+/g;
const ENGLISH_MONTH_YEAR_RE =
  /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/gi;
const STORAGE_EXPANSION_NO_RE = /^\s*No(?=\s*(?:[(,;]|$))/i;
const DOT_GLOBAL_RE = /\./g;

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

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function truncateCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

function createLocalizedSpecResult(
  text: string,
  lang?: 'en' | 'vi'
): { text: string; lang?: 'en' | 'vi' } {
  const result = {} as { text: string; lang?: 'en' | 'vi' };
  setOwnProperty(result, 'text', text);
  if (lang !== undefined) {
    setOwnProperty(result, 'lang', lang);
  }
  return result;
}

export interface SpecUiDictionary {
  sectionEyebrow: string;
  sectionTitle: string;
  sectionBadge: string;
  yes: string;
  no: string;
  supported: string;
  has5gYes: string;
  /** The cellular group heading of a category without 5G (smartwatches). */
  cellularNo5gGroup: string;
  groups: {
    display: string;
    hardware: string;
    camera: string;
    battery: string;
    design: string;
    cellular: string;
    connectivity: string;
    multimedia: string;
    availability: string;
    regulatory: string;
  };
  fields: {
    screenSize: string;
    panelType: string;
    resolution: string;
    refreshRate: string;
    ppi: string;
    protection: string;
    displayFeatures: string;
    chipset: string;
    cpu: string;
    gpu: string;
    ram: string;
    storage: string;
    storageExpansion: string;
    os: string;
    rearSetup: string;
    mainCamera: string;
    secondCamera: string;
    thirdCamera: string;
    fourthCamera: string;
    frontCamera: string;
    videoAndFlash: string;
    batteryCapacity: string;
    batteryType: string;
    chargingTech: string;
    fastCharging: string;
    reverseCharging: string;
    dimensions: string;
    weight: string;
    materialsAndBuild: string;
    resistance: string;
    biometrics: string;
    physicalKeys: string;
    support5g: string;
    networkTech: string;
    simType: string;
    dataSpeed: string;
    bands5g4g: string;
    bands4g: string;
    volteVowifi: string;
    wlan: string;
    bluetooth: string;
    usbPort: string;
    nfc: string;
    locationGps: string;
    sensorsAndOther: string;
    loudspeaker: string;
    jack35mm: string;
    audioFeatures: string;
    announcedDate: string;
    commercialStatus: string;
    msrpPrice: string;
    certifications: string;
    fccApproval: string;
    sarLevel: string;
    sarHeadPrefix: string;
    sarBodyPrefix: string;
  };
}

const SPEC_UI_DICTS: Record<RateLocale, SpecUiDictionary> = {
  vi: {
    sectionEyebrow: 'Thông số chuẩn hóa',
    sectionTitle: 'Thông số kỹ thuật chi tiết',
    sectionBadge: 'Thông số chuẩn hóa',
    yes: 'Có',
    no: 'Không',
    supported: 'Có hỗ trợ',
    has5gYes: 'Có (5G Sub-6 / mmWave)',
    cellularNo5gGroup: 'Mạng di động',
    groups: {
      display: 'Màn hình',
      hardware: 'Phần cứng & Hiệu năng',
      camera: 'Máy ảnh & Quang học',
      battery: 'Pin & Công nghệ sạc',
      design: 'Thiết kế & Độ bền',
      cellular: 'Mạng di động & 5G',
      connectivity: 'Kết nối & Cảm biến',
      multimedia: 'Âm thanh & Đa phương tiện',
      availability: 'Phát hành & Giá niêm yết',
      regulatory: 'Pháp lý, Chứng nhận & SAR',
    },
    fields: {
      screenSize: 'Kích thước màn hình',
      panelType: 'Công nghệ tấm nền',
      resolution: 'Độ phân giải',
      refreshRate: 'Tần số quét',
      ppi: 'Mật độ điểm ảnh',
      protection: 'Kính bảo vệ',
      displayFeatures: 'Tính năng hiển thị',
      chipset: 'Vi xử lý',
      cpu: 'Nhân CPU',
      gpu: 'Đồ họa (GPU)',
      ram: 'Bộ nhớ RAM',
      storage: 'Bộ nhớ trong (ROM)',
      storageExpansion: 'Mở rộng lưu trữ',
      os: 'Hệ điều hành',
      rearSetup: 'Cấu hình cụm sau',
      mainCamera: 'Camera chính (Góc rộng)',
      secondCamera: 'Camera phụ 2 (Góc siêu rộng)',
      thirdCamera: 'Camera phụ 3 (Tele / Zoom)',
      fourthCamera: 'Camera phụ 4 (Tiềm vọng / Cảm biến)',
      frontCamera: 'Camera trước',
      videoAndFlash: 'Quay video & Đèn Flash',
      batteryCapacity: 'Dung lượng pin',
      batteryType: 'Loại pin',
      chargingTech: 'Công nghệ sạc',
      fastCharging: 'Công suất sạc nhanh',
      reverseCharging: 'Sạc ngược',
      dimensions: 'Kích thước thân máy',
      weight: 'Trọng lượng',
      materialsAndBuild: 'Chất liệu & Khung viền',
      resistance: 'Kháng nước & bụi',
      biometrics: 'Bảo mật sinh trắc học',
      physicalKeys: 'Phím vật lý',
      support5g: 'Hỗ trợ 5G',
      networkTech: 'Công nghệ mạng',
      simType: 'Chuẩn SIM',
      dataSpeed: 'Tốc độ dữ liệu',
      bands5g4g: 'Băng tần 5G / 4G',
      bands4g: 'Băng tần 4G',
      volteVowifi: 'VoLTE / VoWiFi',
      wlan: 'Wi-Fi (WLAN)',
      bluetooth: 'Bluetooth',
      usbPort: 'Cổng giao tiếp',
      nfc: 'Kết nối NFC',
      locationGps: 'Định vị vệ tinh (GPS)',
      sensorsAndOther: 'Cảm biến & Kết nối khác',
      loudspeaker: 'Hệ thống loa',
      jack35mm: 'Jack tai nghe 3.5mm',
      audioFeatures: 'Công nghệ âm thanh',
      announcedDate: 'Thời điểm ra mắt',
      commercialStatus: 'Trạng thái thương mại',
      msrpPrice: 'Giá khởi điểm (MSRP)',
      certifications: 'Chứng nhận chất lượng',
      fccApproval: 'Phê duyệt FCC / CE',
      sarLevel: 'Mức bức xạ an toàn (SAR)',
      sarHeadPrefix: 'Đầu',
      sarBodyPrefix: 'Thân',
    },
  },
  en: {
    sectionEyebrow: 'Standardized specs',
    sectionTitle: 'Full specifications',
    sectionBadge: 'Standardized specs',
    yes: 'Yes',
    no: 'No',
    supported: 'Supported',
    has5gYes: 'Yes (5G Sub-6 / mmWave)',
    cellularNo5gGroup: 'Cellular network',
    groups: {
      display: 'Display & panel',
      hardware: 'Hardware & performance',
      camera: 'Camera system',
      battery: 'Battery & charging',
      design: 'Design & durability',
      cellular: 'Cellular & 5G network',
      connectivity: 'Connectivity & sensors',
      multimedia: 'Audio & multimedia',
      availability: 'Availability & MSRP',
      regulatory: 'Regulatory, certifications & SAR',
    },
    fields: {
      screenSize: 'Screen size',
      panelType: 'Panel technology',
      resolution: 'Resolution',
      refreshRate: 'Refresh rate',
      ppi: 'Pixel density',
      protection: 'Protection glass',
      displayFeatures: 'Display features',
      chipset: 'Chipset (SoC)',
      cpu: 'CPU architecture',
      gpu: 'Graphics (GPU)',
      ram: 'Memory (RAM)',
      storage: 'Internal storage',
      storageExpansion: 'Storage expansion',
      os: 'Operating system',
      rearSetup: 'Rear camera setup',
      mainCamera: 'Main camera (wide)',
      secondCamera: 'Second camera (ultrawide)',
      thirdCamera: 'Third camera (telephoto)',
      fourthCamera: 'Fourth camera (periscope / ToF)',
      frontCamera: 'Front camera (selfie)',
      videoAndFlash: 'Video recording & flash',
      batteryCapacity: 'Battery capacity',
      batteryType: 'Battery type',
      chargingTech: 'Charging technology',
      fastCharging: 'Fast charging power',
      reverseCharging: 'Reverse charging',
      dimensions: 'Dimensions',
      weight: 'Weight',
      materialsAndBuild: 'Materials & frame',
      resistance: 'Water & dust resistance',
      biometrics: 'Biometric security',
      physicalKeys: 'Physical controls',
      support5g: '5G support',
      networkTech: 'Network technology',
      simType: 'SIM configuration',
      dataSpeed: 'Data speed',
      bands5g4g: '5G / 4G bands',
      bands4g: '4G bands',
      volteVowifi: 'VoLTE / VoWiFi',
      wlan: 'Wi-Fi (WLAN)',
      bluetooth: 'Bluetooth',
      usbPort: 'USB / I/O port',
      nfc: 'NFC support',
      locationGps: 'Positioning (GPS)',
      sensorsAndOther: 'Sensors & extras',
      loudspeaker: 'Loudspeaker system',
      jack35mm: '3.5mm headphone jack',
      audioFeatures: 'Audio technologies',
      announcedDate: 'Announced date',
      commercialStatus: 'Market status',
      msrpPrice: 'Launch MSRP',
      certifications: 'Quality certifications',
      fccApproval: 'FCC / CE approval',
      sarLevel: 'SAR radiation rating',
      sarHeadPrefix: 'Head',
      sarBodyPrefix: 'Body',
    },
  },
  cs: {
    sectionEyebrow: 'Standardizované parametry',
    sectionTitle: 'Podrobné technické parametry',
    sectionBadge: 'Standardizované parametry',
    yes: 'Ano',
    no: 'Ne',
    supported: 'Podporováno',
    has5gYes: 'Ano (5G Sub-6 / mmWave)',
    cellularNo5gGroup: 'Mobilní sítě',
    groups: {
      display: 'Displej a obrazovka',
      hardware: 'Hardware a výkon',
      camera: 'Fotoaparát a optika',
      battery: 'Baterie a nabíjení',
      design: 'Konstrukce a odolnost',
      cellular: 'Mobilní sítě a 5G',
      connectivity: 'Konektivita a senzory',
      multimedia: 'Zvuk a multimédia',
      availability: 'Dostupnost a cena (MSRP)',
      regulatory: 'Certifikace a hodnota SAR',
    },
    fields: {
      screenSize: 'Úhlopříčka displeje',
      panelType: 'Typ panelu',
      resolution: 'Rozlišení',
      refreshRate: 'Obnovovací frekvence',
      ppi: 'Jemnost displeje',
      protection: 'Ochranné sklo',
      displayFeatures: 'Funkce displeje',
      chipset: 'Čipset (SoC)',
      cpu: 'Procesor (CPU)',
      gpu: 'Grafický čip (GPU)',
      ram: 'Operační paměť (RAM)',
      storage: 'Interní úložiště',
      storageExpansion: 'Rozšíření paměti',
      os: 'Operační systém',
      rearSetup: 'Sestava zadního fotoaparátu',
      mainCamera: 'Hlavní snímač (širokoúhlý)',
      secondCamera: 'Druhý snímač (ultraširokoúhlý)',
      thirdCamera: 'Třetí snímač (Teleobjektiv)',
      fourthCamera: 'Čtvrtý snímač (Periskop / ToF)',
      frontCamera: 'Přední kamera',
      videoAndFlash: 'Záznam videa a blesk',
      batteryCapacity: 'Kapacita baterie',
      batteryType: 'Typ baterie',
      chargingTech: 'Technologie nabíjení',
      fastCharging: 'Výkon rychlého nabíjení',
      reverseCharging: 'Reverzní nabíjení',
      dimensions: 'Rozměry',
      weight: 'Hmotnost',
      materialsAndBuild: 'Materiály a rám',
      resistance: 'Odolnost proti vodě a prachu',
      biometrics: 'Biometrické zabezpečení',
      physicalKeys: 'Fyzická tlačítka',
      support5g: 'Podpora 5G',
      networkTech: 'Síťová technologie',
      simType: 'Typ SIM karty',
      dataSpeed: 'Rychlost dat',
      bands5g4g: 'Pásma 5G / 4G',
      bands4g: 'Pásma 4G',
      volteVowifi: 'VoLTE / VoWiFi',
      wlan: 'Wi-Fi (WLAN)',
      bluetooth: 'Bluetooth',
      usbPort: 'Konektor USB',
      nfc: 'NFC',
      locationGps: 'Navigace (GPS)',
      sensorsAndOther: 'Senzory a další',
      loudspeaker: 'Reproduktory',
      jack35mm: '3.5mm audio konektor',
      audioFeatures: 'Zvukové technologie',
      announcedDate: 'Datum představení',
      commercialStatus: 'Stav prodeje',
      msrpPrice: 'Doporučená cena (MSRP)',
      certifications: 'Certifikace kvality',
      fccApproval: 'Schválení FCC / CE',
      sarLevel: 'Hodnota vyzařování SAR',
      sarHeadPrefix: 'Hlava',
      sarBodyPrefix: 'Tělo',
    },
  },
};

/**
 * The availability group of a place or organization is its operating status,
 * not a release date and a list price (DOS/Rate#2196).
 */
const NON_RETAIL_AVAILABILITY_HEADING: Record<RateLocale, string> = {
  vi: 'Trạng thái hoạt động',
  en: 'Operating status',
  cs: 'Provozní stav',
};

const nonRetailDictCache = new Map<RateLocale, SpecUiDictionary>();

export function getSpecUiDictionary(
  locale?: string,
  options?: { readonly nonRetail?: boolean }
): SpecUiDictionary {
  const safeLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : undefined;
  const lang = normalizeRateLocale(safeLocale);
  const nonRetail = ownProp(options, 'nonRetail') === true;
  if (!nonRetail) return SPEC_UI_DICTS[lang];
  let dict = nonRetailDictCache.get(lang);
  if (!dict) {
    const base = SPEC_UI_DICTS[lang];
    dict = {
      ...base,
      groups: {
        ...base.groups,
        availability: NON_RETAIL_AVAILABILITY_HEADING[lang],
      },
    };
    nonRetailDictCache.set(lang, dict);
  }
  return dict;
}

/**
 * A group heading in the page's language, without a number or a second
 * language (DOS/Rate#1529); a watch's cellular group has no "5G".
 */
export function specGroupHeading(
  ui: SpecUiDictionary,
  group: SpecGroupKey,
  has5g = true
): string {
  if (typeof group !== 'string' || UNSAFE_KEYS.has(group)) return '';
  if (group === 'cellular' && !has5g) {
    const cellularNo5g = ownProp(ui, 'cellularNo5gGroup');
    return typeof cellularNo5g === 'string'
      ? sanitizeLoneSurrogates(cellularNo5g)
      : '';
  }
  const groups = ownProp(ui, 'groups');
  const heading = ownProp(groups, group);
  return typeof heading === 'string' ? sanitizeLoneSurrogates(heading) : '';
}

/** Formats the category's own spec group count badge with locale pluralization. */
export function specSectionBadge(ui: SpecUiDictionary, count: number): string {
  const rawBadge = ownProp(ui, 'sectionBadge');
  const badge =
    typeof rawBadge === 'string' ? sanitizeLoneSurrogates(rawBadge) : '';
  const safeCount =
    typeof count === 'number' && Number.isFinite(count)
      ? Math.max(0, Math.trunc(normalizeZero(count)))
      : 0;
  if (badge === 'Standardized specs' || badge.includes('spec groups')) {
    return `${safeCount} ${safeCount === 1 ? 'spec group' : 'spec groups'}`;
  }
  if (
    badge === 'Standardizované parametry' ||
    badge.includes('skupin parametrů')
  ) {
    if (safeCount === 1) return '1 skupina parametrů';
    if (safeCount >= 2 && safeCount <= 4) {
      return `${safeCount} skupiny parametrů`;
    }
    return `${safeCount} skupin parametrů`;
  }
  if (LEADING_DIGITS_RE.test(badge)) {
    return badge.replace(LEADING_DIGITS_RE, String(safeCount));
  }
  return `${safeCount} nhóm thông số`;
}

const MONTH_VI_MAP: ReadonlyMap<string, string> = new Map([
  ['january', 'Tháng 01'],
  ['february', 'Tháng 02'],
  ['march', 'Tháng 03'],
  ['april', 'Tháng 04'],
  ['may', 'Tháng 05'],
  ['june', 'Tháng 06'],
  ['july', 'Tháng 07'],
  ['august', 'Tháng 08'],
  ['september', 'Tháng 09'],
  ['october', 'Tháng 10'],
  ['november', 'Tháng 11'],
  ['december', 'Tháng 12'],
]);

const MONTH_CS_MAP: ReadonlyMap<string, string> = new Map([
  ['january', 'Leden'],
  ['february', 'Únor'],
  ['march', 'Březen'],
  ['april', 'Duben'],
  ['may', 'Květen'],
  ['june', 'Červen'],
  ['july', 'Červenec'],
  ['august', 'Srpen'],
  ['september', 'Září'],
  ['october', 'Říjen'],
  ['november', 'Listopad'],
  ['december', 'Prosinec'],
]);

const VI_SPEC_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\bQuad Camera\b/gi, 'Cụm 4 camera'],
  [/\bTriple Camera\b/gi, 'Cụm 3 camera'],
  [/\bDual Camera\b/gi, 'Cụm camera kép'],
  [/\bSingle Camera\b/gi, 'Camera đơn'],
  [/\bAvailable\.\s*Released\s+/gi, 'Đang kinh doanh - Phát hành '],
  [/\bAvailable\b/gi, 'Đang kinh doanh'],
  [/\bNo card slot\b/gi, 'Không hỗ trợ thẻ nhớ'],
  [/\bnon-removable\b/gi, 'liền máy'],
  [/\bdust\/water resistant\b/gi, 'kháng bụi và nước'],
  [/\bwater resistant\b/gi, 'kháng nước'],
  [
    /\bup to (\d+(?:\.\d+)?m) for (\d+) min\b/gi,
    'ở độ sâu tới $1 trong $2 phút',
  ],
  [/\bGlass front\b/gi, 'Mặt trước kính'],
  [/\bglass back\b/gi, 'mặt lưng kính'],
  [/\btitanium frame\s*\(grade\s*(\d+)\)/gi, 'khung Titan cấp độ $1'],
  [/\btitanium frame\b/gi, 'khung Titan'],
  [/\baerospace-grade aluminum frame\b/gi, 'khung nhôm hàng không vũ trụ'],
  [/\baluminum frame\b/gi, 'khung nhôm'],
  [/\bstainless steel frame\b/gi, 'khung thép không gỉ'],
  [/\bcolor-infused glass back\b/gi, 'mặt lưng kính pha màu'],
  [/\bunder display,\s*ultrasonic\b/gi, 'dưới màn hình (siêu âm)'],
  [/\bunder display,\s*optical\b/gi, 'dưới màn hình (quang học)'],
  [/\bFingerprint\b/gi, 'Vân tay'],
  [/\baccelerometer\b/gi, 'gia tốc kế'],
  [/\bgyro\b/gi, 'con quay hồi chuyển'],
  [/\bproximity\b/gi, 'tiệm cận'],
  [/\bcompass\b/gi, 'la bàn'],
  [/\bbarometer\b/gi, 'áp kế'],
  [/\bStereo speakers\b/gi, 'Hệ thống loa kép Stereo'],
  [/\bwith stereo speakers\b/gi, 'loa kép Stereo'],
  [/\(wide\)/gi, '(góc rộng)'],
  [/\(ultrawide\)/gi, '(góc siêu rộng)'],
  [/\(periscope telephoto\)/gi, '(tiềm vọng tele)'],
  [/\(periscope tetraprism telephoto\)/gi, '(tiềm vọng tứ lăng kính tele)'],
  [/\(telephoto\)/gi, '(tele)'],
  [/\(variable aperture\)/gi, '(khẩu độ biến thiên)'],
  [/\bmulti-directional PDAF\b/gi, 'lấy nét đa hướng PDAF'],
  [/\bdual pixel PDAF\b/gi, 'lấy nét Dual Pixel PDAF'],
  [/\bsensor-shift OIS\b/gi, 'chống rung dịch chuyển cảm biến (OIS)'],
  // The rule above already names the OIS it rewrites (DOS/Rate#1210).
  [/(?<!cảm biến \()\bOIS\b/g, 'chống rung quang học OIS'],
  [/(?<!\d)(\d{1,3}(?:\.\d{1,2})?x)\s+optical zoom\b/gi, 'zoom quang $1'],
  [/\boptical zoom\b/gi, 'zoom quang học'],
  [/\bDual-LED dual-tone flash\b/gi, 'Đèn flash LED kép 2 tông màu'],
  [/\bLED flash\b/gi, 'Đèn flash LED'],
  [/\breverse wireless\b/gi, 'sạc ngược không dây'],
  [/\breverse wired\b/gi, 'sạc ngược có dây'],
  [/\bwireless\b/gi, 'không dây'],
  [/\bwired\b/gi, 'có dây'],
  [/\b(\d+)%\s+in\s+(\d+)\s+min\b/gi, '$1% trong $2 phút'],
  [/\(typ\)/gi, '(tiêu chuẩn)'],
  [/\(peak\)/gi, '(đỉnh)'],
  [/\(HBM\)/gi, '(HBM)'],
  [/\bratio\b/gi, 'tỷ lệ'],
  [/\bpixels\b/gi, 'pixel'],
  [/\bppi density\b/gi, 'ppi'],
  [/\bdual-band\b/gi, 'băng tần kép'],
  [/\bperformance\b/gi, 'hiệu năng'],
  [/\befficiency\b/gi, 'tiết kiệm điện'],
  [/\(photo\/panorama\)/gi, '(ảnh/toàn cảnh)'],
  // Foldable and dual-screen phones (DOS/Rate#2205).
  [/\bin the box\b/gi, 'cài sẵn'],
  [/\binner:/gi, 'Màn trong:'],
  [/\bouter:/gi, 'màn ngoài:'],
  [/\bfoldable OLED\b/gi, 'OLED gập'],
  [/\bwide-angle OLED\b/gi, 'OLED góc rộng'],
  [/\bnano-texture\b/gi, 'phủ nano-texture'],
  [/\bon both displays\b/gi, 'trên cả hai màn hình'],
  [/\bboth\b/gi, 'cả hai'],
  [/\bup to\b/gi, 'tối đa'],
  [/\(HDR peak\)/gi, '(HDR tối đa)'],
  [/\(outdoor peak\)/gi, '(ngoài trời tối đa)'],
  [/\b(\d+(?:\.\d+)?) nit min\b/gi, '$1 nit tối thiểu'],
  [/\bwide colou?r\b/gi, 'dải màu rộng'],
  [/\bcontrast\b/gi, 'độ tương phản'],
  [/\bApple Pencil \(USB-C\) support\b/gi, 'hỗ trợ Apple Pencil (USB-C)'],
  [/\bOcta-core\b/gi, '8 nhân'],
  [/\bHexa-core\b/gi, '6 nhân'],
  [/\bDeca-core\b/gi, '10 nhân'],
];

// A letter only Vietnamese uses among the spec languages.
const VI_LETTER_RE =
  /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệĩỉịọỏốồổỗộớờởỡợũụủứừửữựỳỵỷỹ]/i;

// Lowercase tokens a translated value may keep: units and Wi-Fi standards.
const UNTRANSLATED_TOKENS = new Set([
  'mm',
  'cm',
  'nm',
  'kg',
  'mah',
  'wh',
  'hz',
  'khz',
  'mhz',
  'ghz',
  'nits',
  'ppi',
  'dpi',
  'min',
  'ms',
  'gb',
  'tb',
  'mb',
  'kb',
  'mp',
  'fps',
  'db',
  'dba',
  'mw',
  'kw',
  'cd',
  'in',
  'inch',
  'inches',
  'nit',
  'oz',
  'ac',
  'ax',
  'be',
]);

/**
 * The lowercase English words the Vietnamese replacements leave behind, such
 * as "fast charging" in "Wireless fast charging". Capitalised names (Retina,
 * Digital Crown) and units do not count.
 */
export function untranslatedViWords(text: string): string[] {
  if (typeof text !== 'string') return [];
  let rest = truncateCodePoints(sanitizeLoneSurrogates(text), 10_000);
  for (let i = 0; i < VI_SPEC_REPLACEMENTS.length; i += 1) {
    const entry = VI_SPEC_REPLACEMENTS[i];
    if (!entry) continue;
    rest = rest.replace(entry[0], ' ');
  }
  // Whole words, Vietnamese letters included, so "thông" is not read as
  // "th" and "ng".
  const matches = rest.match(UNICODE_LETTERS_GLOBAL_RE);
  if (!matches) return [];
  const out: string[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const word = matches[i]!;
    if (LOWERCASE_ASCII_WORD_RE.test(word) && !UNTRANSLATED_TOKENS.has(word)) {
      appendItem(out, word);
    }
  }
  return out;
}

// A grouped VND amount as it is stored, "22.990.000₫" or "37.499.000 đ": the
// dot-grouped digits and the sign after them. Digits without a sign are left
// alone, "5.000" in "5.000 mAh" may be a decimal, and a sign that starts a
// longer word is not a sign: "1.000 điểm", "22.990.000 đồng" (DOS/Rate#2636).
const STORED_VND_AMOUNT_RE =
  /\b(\d{1,3}(?:\.\d{3})+)\s{0,2}(?:₫|đ|VNĐ|VND)(?![\p{L}\p{M}])/giu;

/**
 * Rewrites the VND amounts stored in Vietnamese grouping (`22.990.000₫
 * (VN/A)`) with the page locale's price format (`22,990,000 ₫ (VN/A)`), the
 * suffix kept. Vietnamese pages keep the stored text; text with no sign after
 * its digits stays as it is.
 */
export function localizeStoredVndAmounts(
  text: string,
  locale?: string
): string {
  if (typeof text !== 'string') return '';
  const clean = sanitizeLoneSurrogates(text);
  const safeLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : undefined;
  const lang = normalizeRateLocale(safeLocale);
  if (lang === 'vi') return clean;
  return clean.replace(STORED_VND_AMOUNT_RE, (full, grouped: string) => {
    const amount = Number(grouped.replace(DOT_GLOBAL_RE, ''));
    return Number.isFinite(amount)
      ? formatPriceVnd(normalizeZero(amount), lang)
      : full;
  });
}

const EN_SPEC_REPLACEMENTS: Array<[RegExp, string]> = [
  [/Không hỗ trợ thẻ nhớ/gi, 'No card slot'],
  [/Không hỗ trợ/gi, 'Not supported'],
  [/Đang kinh doanh/gi, 'Available'],
  [/Có hỗ trợ/gi, 'Supported'],
  [
    /Khung nhôm hàng không, mặt lưng kính pha màu nhám/gi,
    'Aerospace aluminum frame, matte color-infused glass back',
  ],
  [/Khung Titan cấp độ 5/gi, 'Grade 5 Titanium frame'],
  [/kháng nước và bụi\s+(IP\d+[A-Z]?)/gi, '$1 dust/water resistant'],
  [
    /ngâm nước sâu (\d+(?:\.\d+)?m) trong (\d+) phút/gi,
    'immersible up to $1 for $2 min',
  ],
  [/Cụm 4 camera/gi, 'Quad Camera'],
  [/Cụm 3 camera/gi, 'Triple Camera'],
  [/Cụm camera kép/gi, 'Dual Camera'],
  [/Camera đơn/gi, 'Single Camera'],
];

/**
 * Spells out a storage expansion value stored as a bare "No", which means
 * no card slot, so `localizeSpecValue` can translate it (DOS/Rate#1214).
 */
export function normalizeStorageExpansion(raw: string): string {
  if (typeof raw !== 'string') return '';
  return sanitizeLoneSurrogates(raw).replace(
    STORAGE_EXPANSION_NO_RE,
    'No card slot'
  );
}

const DISALLOWED_SPEC_TEXT_REGEX =
  /^(?:null|undefined|nan|none|n\/a|infinity|-infinity|__proto__|constructor|prototype)$/i;

/**
 * Localizes a raw technical specification string into the active locale
 * (`vi`, `en`, or `cs`) while preserving technical units and standards.
 */
export function localizeSpecValue(
  raw: string | number | boolean | null | undefined,
  locale?: string
): string {
  if (raw === null || raw === undefined) return '-';
  const safeLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : undefined;
  const lang = normalizeRateLocale(safeLocale);
  const dict = SPEC_UI_DICTS[lang];

  if (typeof raw === 'boolean') {
    return raw ? dict.yes : dict.no;
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? String(normalizeZero(raw)) : '-';
  }
  if (typeof raw !== 'string') {
    return '-';
  }

  let text = truncateCodePoints(
    collapseWhitespace(
      stripSourceMarkup(sanitizeLoneSurrogates(raw)).replace(
        CONTROL_CHARS_GLOBAL_RE,
        ' '
      ),
      lang
    ).trim(),
    2_000
  );
  if (!text || text === '-' || DISALLOWED_SPEC_TEXT_REGEX.test(text)) {
    return '-';
  }

  if (lang === 'vi') {
    // A value the phrase map cannot cover stays whole in its source
    // language rather than half translated, as in "không dây fast
    // charging" (DOS/Rate#1187); checked before any rewrite, months too.
    // A value already stored partly in Vietnamese is mixed at the source;
    // translating its known phrases still leaves less English.
    if (!VI_LETTER_RE.test(text) && untranslatedViWords(text).length > 0) {
      return text;
    }
    text = text.replace(ENGLISH_MONTH_YEAR_RE, (_, m: string, y: string) => {
      const mapped = MONTH_VI_MAP.get(m.toLowerCase());
      return mapped ? `${mapped}/${y}` : `${m} ${y}`;
    });
    for (let i = 0; i < VI_SPEC_REPLACEMENTS.length; i += 1) {
      const entry = VI_SPEC_REPLACEMENTS[i];
      if (!entry) continue;
      text = text.replace(entry[0], entry[1]);
    }
    return text;
  }

  if (lang === 'en') {
    text = localizeStoredVndAmounts(text, lang);
    for (let i = 0; i < EN_SPEC_REPLACEMENTS.length; i += 1) {
      const entry = EN_SPEC_REPLACEMENTS[i];
      if (!entry) continue;
      text = text.replace(entry[0], entry[1]);
    }
    // The recurring phrases (DOS/Rate#2633) are all or nothing: a value they
    // leave part Vietnamese ("Sạc nhanh 45W, pin trâu") keeps the text the
    // older maps gave it, never a new half-English mix.
    const phrased = applyRecurringViToEn(text);
    return isVietnamese(phrased) ? text : phrased;
  }

  // Czech ('cs')
  const stored = localizeStoredVndAmounts(text, lang);
  text = stored.replace(ENGLISH_MONTH_YEAR_RE, (_, m: string, y: string) => {
    const mapped = MONTH_CS_MAP.get(m.toLowerCase());
    return mapped ? `${mapped} ${y}` : `${m} ${y}`;
  });
  for (let i = 0; i < EN_SPEC_REPLACEMENTS.length; i += 1) {
    const entry = EN_SPEC_REPLACEMENTS[i];
    if (!entry) continue;
    text = text.replace(entry[0], entry[1]);
  }
  // The Czech glossary (DOS/Rate#2799) takes a value it covers whole. Any
  // other value stays as stored, in its own language, never with a Czech
  // phrase spliced in (DOS/Rate#2800). Either way a measured number gets the
  // Czech decimal comma.
  return localizeMeasuredDecimals(localizeCsSpecText(text) ?? stored, lang);
}

/**
 * A spec value as the page shows it, with the language to mark it in when
 * that is not the page's: Vietnamese source text, or English source text the
 * localizer left as it was on a Czech or Vietnamese page, so screen readers
 * read it in its own language (DOS/Rate#699, #1371). A value the localizer
 * changed is the page's language, or mixed, and gets no mark.
 */
export function localizedSpecValue(
  raw: string | number | boolean | null | undefined,
  locale?: string
): { text: string; lang?: 'en' | 'vi' } {
  const safeLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : undefined;
  const text = localizeSpecValue(raw, safeLocale);
  if (typeof raw !== 'string') return createLocalizedSpecResult(text);
  const page = normalizeRateLocale(safeLocale);
  if (isVietnamese(text)) {
    return page === 'vi'
      ? createLocalizedSpecResult(text)
      : createLocalizedSpecResult(text, 'vi');
  }
  if (page === 'en') return createLocalizedSpecResult(text);
  const source = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(WHITESPACE_GLOBAL_RE, ' ')
    .trim();
  // Lowercase words, not names or units: "glass", "battery life".
  const words = text.match(UNICODE_LETTERS_GLOBAL_RE);
  let hasEnglishWords = false;
  if (words) {
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i]!;
      if (
        LOWERCASE_ASCII_WORD_RE.test(word) &&
        !UNTRANSLATED_TOKENS.has(word)
      ) {
        hasEnglishWords = true;
        break;
      }
    }
  }
  // A kept English value only gains the Czech decimal comma (DOS/Rate#2800).
  return text === localizeMeasuredDecimals(source, page) && hasEnglishWords
    ? createLocalizedSpecResult(text, 'en')
    : createLocalizedSpecResult(text);
}

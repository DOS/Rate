import type { SpecGroupKey } from '@repo/shared-data/rules';
import { collapseWhitespace, formatPriceVnd } from './locale-format';
import { isVietnamese } from './content-lang';
import { type RateLocale, normalizeRateLocale } from './rate-i18n';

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
  const lang = normalizeRateLocale(locale);
  if (!options?.nonRetail) return SPEC_UI_DICTS[lang];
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
  return group === 'cellular' && !has5g
    ? ui.cellularNo5gGroup
    : ui.groups[group];
}

/** Formats the category's own spec group count badge with locale pluralization. */
export function specSectionBadge(ui: SpecUiDictionary, count: number): string {
  if (
    ui.sectionBadge === 'Standardized specs' ||
    ui.sectionBadge.includes('spec groups')
  ) {
    return `${count} ${count === 1 ? 'spec group' : 'spec groups'}`;
  }
  if (
    ui.sectionBadge === 'Standardizované parametry' ||
    ui.sectionBadge.includes('skupin parametrů')
  ) {
    if (count === 1) return '1 skupina parametrů';
    if (count >= 2 && count <= 4) return `${count} skupiny parametrů`;
    return `${count} skupin parametrů`;
  }
  if (/^\d+/.test(ui.sectionBadge)) {
    return ui.sectionBadge.replace(/^\d+/, String(count));
  }
  return `${count} nhóm thông số`;
}

const MONTH_VI_MAP: Record<string, string> = {
  january: 'Tháng 01',
  february: 'Tháng 02',
  march: 'Tháng 03',
  april: 'Tháng 04',
  may: 'Tháng 05',
  june: 'Tháng 06',
  july: 'Tháng 07',
  august: 'Tháng 08',
  september: 'Tháng 09',
  october: 'Tháng 10',
  november: 'Tháng 11',
  december: 'Tháng 12',
};

const MONTH_CS_MAP: Record<string, string> = {
  january: 'Leden',
  february: 'Únor',
  march: 'Březen',
  april: 'Duben',
  may: 'Květen',
  june: 'Červen',
  july: 'Červenec',
  august: 'Srpen',
  september: 'Září',
  october: 'Říjen',
  november: 'Listopad',
  december: 'Prosinec',
};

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
  let rest = text;
  for (const [pattern] of VI_SPEC_REPLACEMENTS) {
    rest = rest.replace(pattern, ' ');
  }
  // Whole words, Vietnamese letters included, so "thông" is not read as
  // "th" and "ng".
  return (rest.match(/\p{L}+/gu) ?? []).filter(
    (word) => /^[a-z]{2,}$/.test(word) && !UNTRANSLATED_TOKENS.has(word)
  );
}

/**
 * A Vietnamese phrase as a whole-word pattern. `\\b` does not see Vietnamese
 * letters as word characters, so the edges are Unicode letter lookarounds.
 */
const viWord = (phrase: string, lookahead = ''): RegExp =>
  new RegExp(
    `(?<![\\p{L}\\p{M}])${phrase.replace(/ /g, '\\s+')}(?![\\p{L}\\p{M}])${lookahead}`,
    'giu'
  );

/**
 * The Vietnamese phrases the key specs and spec values repeat (DOS/Rate#2633),
 * in English. Longer phrases first. The `en` locale only rewrites what it
 * knows: a value with any other Vietnamese stays as it is stored.
 */
const RECURRING_VI_TO_EN: Array<[RegExp, string]> = [
  [viWord('xem video đến'), 'video playback up to'],
  [/(?<![\p{L}\p{M}\d.,])1\s*giờ(?![\p{L}\p{M}])/giu, '1 hour'],
  [/(?<![\p{L}\p{M}])(\d+(?:[.,]\d+)?)\s*giờ(?![\p{L}\p{M}])/giu, '$1 hours'],
  [/(?<![\p{L}\p{M}])(\d+)\s*phút(?![\p{L}\p{M}])/giu, '$1 min'],
  [/(?<![\p{L}\p{M}])(\d+)\s*nhân(?![\p{L}\p{M}])/giu, '$1-core'],
  [viWord('sạc không dây'), 'wireless charging'],
  [viWord('sạc ngược'), 'reverse charging'],
  [viWord('sạc nhanh'), 'fast charging'],
  [viWord('sạc'), 'charging'],
  [viWord('có dây'), 'wired'],
  [viWord('không dây'), 'wireless'],
  [viWord('ngoài trời'), 'outdoor'],
  [viWord('Loa kép Stereo'), 'Dual stereo speakers'],
  [viWord('Loa kép'), 'Dual speakers'],
  [viWord('ánh sáng xanh thấp'), 'low blue light'],
  [viWord('giải pháp phần cứng'), 'hardware solution'],
  [viWord('giải pháp phần mềm'), 'software solution'],
  [viWord('không nhấp nháy'), 'flicker-free'],
  [viWord('Hiện có sẵn'), 'Available'],
  [/\(\s*hỗ trợ(?![\p{L}\p{M}])/giu, '(supports'],
  [viWord('hỗ trợ'), 'with support for'],
  // "Chính 6.9" ... phụ 4.1" ..." on a foldable: main and secondary screen.
  [/(?<![\p{L}\p{M}])Chính(?=\s*[\d"“])/gu, 'Main'],
  [/(?<![\p{L}\p{M}])phụ(?=\s*[\d"“])/giu, 'secondary'],
];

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
  const lang = normalizeRateLocale(locale);
  if (lang === 'vi') return text;
  return text.replace(STORED_VND_AMOUNT_RE, (_, grouped: string) =>
    formatPriceVnd(Number(grouped.replace(/\./g, '')), lang)
  );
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

const CS_SPEC_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\bQuad Camera\b|Cụm 4 camera/gi, 'Čtyřnásobný fotoaparát'],
  [/\bTriple Camera\b|Cụm 3 camera/gi, 'Trojitý fotoaparát'],
  [/\bDual Camera\b|Cụm camera kép/gi, 'Duální fotoaparát'],
  [/\bSingle Camera\b|Camera đơn/gi, 'Jediný fotoaparát'],
  [/\bAvailable\b|Đang kinh doanh/gi, 'V prodeji'],
  [/\bNo card slot\b|Không hỗ trợ thẻ nhớ/gi, 'Bez slotu na paměťovou kartu'],
  [/\bnon-removable\b/gi, 'nevyměnitelná'],
  [/\bdust\/water resistant\b/gi, 'odolnost proti prachu a vodě'],
  [
    /\bup to (\d+(?:\.\d+)?m) for (\d+) min\b/gi,
    'do hloubky $1 po dobu $2 min',
  ],
  [/\bStereo speakers\b/gi, 'Stereo reproduktory'],
  [/\btitanium frame\b/gi, 'titanový rám'],
  [/\baluminum frame\b/gi, 'hliníkový rám'],
  [/\(wide\)/gi, '(širokoúhlý)'],
  [/\(ultrawide\)/gi, '(ultraširokoúhlý)'],
  [/\(periscope telephoto\)/gi, '(periskopický teleobjektiv)'],
  [/\(telephoto\)/gi, '(teleobjektiv)'],
  [/\boptical zoom\b/gi, 'optický zoom'],
];

/**
 * Spells out a storage expansion value stored as a bare "No", which means
 * no card slot, so `localizeSpecValue` can translate it (DOS/Rate#1214).
 */
export function normalizeStorageExpansion(raw: string): string {
  return raw.replace(/^\s*No(?=\s*(?:[(,;]|$))/i, 'No card slot');
}

/**
 * Drops a crawler fragment left in a stored value: `Available ([link-removed]:
 * "Hiện có sẵn")` reads `Available` (DOS/Rate#2633). The stored text is not
 * changed, only what the page shows.
 */
export function stripSourceMarkup(raw: string): string {
  // Fast exit keeps long adversarial input linear (DOS/Rate#2564 ReDoS suite).
  if (!/\[link-removed\]/i.test(raw)) return raw;
  return raw
    .replace(
      /\(?\s?\[link-removed\]\s*:\s*(?:"[^"]{0,200}"|'[^']{0,200}')\s*\)?/gi,
      ''
    )
    .replace(/\s?\[link-removed\]/gi, '')
    .trim();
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
  const lang = normalizeRateLocale(locale);
  const dict = SPEC_UI_DICTS[lang];

  if (typeof raw === 'boolean') {
    return raw ? dict.yes : dict.no;
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? String(raw) : '-';
  }
  if (typeof raw !== 'string') {
    return '-';
  }

  let text = collapseWhitespace(
    stripSourceMarkup(raw).replace(/\p{Cc}+/gu, ' '),
    lang
  )
    .trim()
    .slice(0, 2_000);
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
    text = text.replace(
      /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/gi,
      (_, m: string, y: string) => {
        const mapped = MONTH_VI_MAP[m.toLowerCase()];
        return mapped ? `${mapped}/${y}` : `${m} ${y}`;
      }
    );
    for (const [pattern, replacement] of VI_SPEC_REPLACEMENTS) {
      text = text.replace(pattern, replacement);
    }
    return text;
  }

  if (lang === 'en') {
    text = localizeStoredVndAmounts(text, lang);
    for (const [pattern, replacement] of EN_SPEC_REPLACEMENTS) {
      text = text.replace(pattern, replacement);
    }
    for (const [pattern, replacement] of RECURRING_VI_TO_EN) {
      text = text.replace(pattern, replacement);
    }
    return text;
  }

  // Czech ('cs')
  text = localizeStoredVndAmounts(text, lang);
  text = text.replace(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/gi,
    (_, m: string, y: string) => {
      const mapped = MONTH_CS_MAP[m.toLowerCase()];
      return mapped ? `${mapped} ${y}` : `${m} ${y}`;
    }
  );
  for (const [pattern, replacement] of EN_SPEC_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  for (const [pattern, replacement] of CS_SPEC_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  return text;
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
  const text = localizeSpecValue(raw, locale);
  if (typeof raw !== 'string') return { text };
  const page = normalizeRateLocale(locale);
  if (isVietnamese(text))
    return page === 'vi' ? { text } : { text, lang: 'vi' };
  if (page === 'en') return { text };
  const source = raw
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Lowercase words, not names or units: "glass", "battery life".
  const hasEnglishWords = (text.match(/\p{L}+/gu) ?? []).some(
    (word) => /^[a-z]{2,}$/.test(word) && !UNTRANSLATED_TOKENS.has(word)
  );
  return text === source && hasEnglishWords ? { text, lang: 'en' } : { text };
}

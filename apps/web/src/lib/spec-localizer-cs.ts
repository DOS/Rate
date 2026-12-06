/*
 * Czech spec values (DOS/Rate#2799).
 *
 * Spec text is stored as one string, in Vietnamese, in English, or mixed, so
 * the `cs` locale showed it as stored. This is the Czech phrase glossary:
 * the phrases the stored values repeat, in Czech, applied in order. It is all
 * or nothing: a value that still holds Vietnamese letters or an English word
 * of `EN_STOP_WORDS` after the glossary is not a Czech value, and
 * `localizeCsSpecText` returns `null` for it so the caller keeps the older
 * flow. The glossary is server-side data: it is imported by `spec-localizer`
 * only, never by a component that ships on the product page (phone budget,
 * e2e/perf-budget.spec.ts).
 */

import { localizeColorName } from './color-names';
import { isVietnamese } from './content-lang';
import { CS_KEY_SPEC_RULES } from './key-spec-text';
import {
  CS_EXTRA_EARLY_PHRASES,
  CS_EXTRA_EARLY_RULES,
  CS_EXTRA_LATE_PHRASES,
  CS_EXTRA_LATE_RULES,
  CS_EXTRA_TECHNICAL_WORDS,
  type CsExtraRule,
} from './spec-localizer-cs-extra';

type CsRule = [RegExp, string | ((...match: string[]) => string)];

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;
const SPACE_RE = / /g;
const WORD_SPLIT_RE = /[^\p{L}\p{M}\d]+/u;
const SENTENCE_END_RE = /[.!?]\s+$/;
const STARTS_LETTER_RE = /^\p{L}/u;
const STARTS_UPPER_THEN_LOWER_RE = /^\p{Lu}\p{Ll}/u;
const KEEP_UPPER_PREFIX_RE = /^(?:Vietnam|Model|Hallův)/u;
const COMMA_SEP_RE = /,\s*/;
const VI_MARKER_RE =
  /(?<![\p{L}\p{M}])(?:Chính|phụ|trước|Sau)(?![\p{L}\p{M}])/u;
const VI_ASCII_MARKER_RE =
  /(?<![\p{L}\p{M}])(?:khung|nhom|kinh|loa|kep|lung)(?![\p{L}\p{M}])/iu;
const STARTS_UPPER_RE = /^\p{Lu}/u;
const STARTS_LOWER_RE = /^\p{Ll}/u;

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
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

function appendItem<T>(list: T[], value: T): void {
  setOwnProperty(list, list.length, value);
}

const CS_MONTH_GENITIVE: ReadonlyMap<string, string> = new Map([
  ['january', 'ledna'],
  ['february', 'února'],
  ['march', 'března'],
  ['april', 'dubna'],
  ['may', 'května'],
  ['june', 'června'],
  ['july', 'července'],
  ['august', 'srpna'],
  ['september', 'září'],
  ['october', 'října'],
  ['november', 'listopadu'],
  ['december', 'prosince'],
]);

const MONTHS =
  'January|February|March|April|May|June|July|August|September|October|November|December';

/**
 * The literal a rule needs in the (lowercased) text before it can match. A
 * rule without one always runs. Skipping the rules whose anchor is absent
 * keeps a long value cheap and compiles only the regexes a value needs.
 */
const ANCHORS = new WeakMap<RegExp, string>();

/** The Czech text of every `phrase` rule, for the allowed-words set. */
const PHRASE_OUTPUTS: string[] = [];

/** Whole phrase, any case, any run of spaces; Vietnamese letters count as letters. */
const phrase = (text: string, out: string): CsRule => {
  const re = new RegExp(
    `(?<![\\p{L}\\p{M}\\d])${text
      .replace(REGEX_META_RE, '\\$&')
      .replace(SPACE_RE, '\\s+')}(?![\\p{L}\\p{M}])`,
    'giu'
  );
  const words = text.toLowerCase().split(WORD_SPLIT_RE).filter(Boolean);
  const longest = words.sort((a, b) => b.length - a.length)[0];
  if (longest) ANCHORS.set(re, longest);
  // A phrase that starts a value or a sentence keeps its capital: "Sạc nhanh
  // 35W" is "Rychlé nabíjení 35W"; the same words after a comma or a semicolon
  // stay lowercase, whatever case the stored text had.
  appendItem(PHRASE_OUTPUTS, out);
  const capital = out.charAt(0).toUpperCase() + out.slice(1);
  return [
    re,
    (match: string, ...rest: unknown[]) => {
      const rawOffset = typeof rest[0] === 'number' ? rest[0] : 0;
      const offset =
        Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
      const whole = typeof rest[1] === 'string' ? rest[1] : '';
      const startsSentence =
        offset === 0 || SENTENCE_END_RE.test(whole.slice(0, offset));
      return startsSentence && STARTS_LETTER_RE.test(match) ? capital : out;
    },
  ];
};

/**
 * A phrase's Czech text with its first letter lowercase unless it starts with
 * an acronym or a name ("FM rádio"): `phrase` capitalizes it where a sentence
 * starts.
 */
const lowerFirst = (out: string): string =>
  STARTS_UPPER_THEN_LOWER_RE.test(out) && !KEEP_UPPER_PREFIX_RE.test(out)
    ? out.charAt(0).toLowerCase() + out.slice(1)
    : out;

/** A rule of `spec-localizer-cs-extra`, with its anchor registered. */
const extraRule = ([re, out, anchor, words]: CsExtraRule): CsRule => {
  ANCHORS.set(re, anchor);
  if (words) appendItem(PHRASE_OUTPUTS, words);
  return [re, out];
};

/**
 * The older Czech phrase rules. They only run inside the glossary now, where
 * a value must be Czech from end to end to be used (DOS/Rate#2800).
 */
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
 * Longest and most specific first: a later rule never sees the text an
 * earlier one rewrote as a phrase of its own.
 */
export const CS_GLOSSARY: CsRule[] = [
  // Release dates: "Released 2026, October 23" is "Vydáno 23. října 2026".
  [
    new RegExp(`(\\d{4}),\\s+(${MONTHS})\\s+(\\d{1,2})(?!\\d)`, 'gi'),
    (_m, year = '', month = '', day = '') => {
      const dayNum = Number(day);
      const safeDay = Number.isFinite(dayNum)
        ? dayNum === 0
          ? 0
          : Math.trunc(dayNum)
        : day;
      return `${safeDay}. ${CS_MONTH_GENITIVE.get(month.toLowerCase()) ?? month} ${year}`;
    },
  ],
  phrase('pre-orders from', 'předobjednávky od'),
  phrase('Vietnam in the first wave of countries', 'Vietnam v první vlně zemí'),
  phrase('Released', 'Vydáno'),
  phrase('Model numbers', 'Čísla modelů'),
  phrase(
    'other countries and regions, which covers Vietnam',
    'ostatní země a regiony včetně Vietnamu'
  ),
  phrase('United Arab Emirates', 'Spojené arabské emiráty'),
  phrase('United States', 'Spojené státy'),
  phrase('U.S. Virgin Islands', 'Americké Panenské ostrovy'),
  phrase('Puerto Rico', 'Portoriko'),
  phrase('Saudi Arabia', 'Saúdská Arábie'),
  phrase('China mainland', 'pevninská Čína'),
  phrase('Bahrain', 'Bahrajn'),
  phrase('Canada', 'Kanada'),
  phrase('Japan', 'Japonsko'),
  phrase('Kuwait', 'Kuvajt'),
  phrase('Mexico', 'Mexiko'),
  phrase('Qatar', 'Katar'),
  phrase('SKU suffix', 'přípona SKU'),

  // Compounds with "up to", "and", "with", release and charging lines
  // (DOS/Rate#2799, sweep of the top phones and tablets).
  ...CS_EXTRA_EARLY_PHRASES.map(([text, out]) => phrase(text, lowerFirst(out))),
  ...CS_EXTRA_EARLY_RULES.map(extraRule),
  // "163.44 x 78.27 x 8.65 mm (Đen, Tím)": the colours read as colour names.
  [
    /(?<=\d mm \()([^()]+)(?=\))/gu,
    (_m, colors = '') => {
      const parts = colors.split(COMMA_SEP_RE);
      const outParts: string[] = [];
      for (let i = 0; i < parts.length; i += 1) {
        appendItem(outParts, localizeColorName(parts[i] ?? '', 'cs'));
      }
      return outParts.join(', ');
    },
  ],

  // Vietnamese and English key specs: chip, screen, battery.
  ...CS_KEY_SPEC_RULES,

  // Vietnamese table values.
  [/\(hỗ trợ\s+/giu, '(podpora '],
  [/cam kết\s+(\d+)\s+năm cập nhật OS/giu, 'záruka $1 let aktualizací OS'],
  phrase('Loa kép Stereo tinh chỉnh bởi', 'Dva stereo reproduktory laděné'),
  phrase(
    'Loa kép Stereo + Hệ thống 4 micro chuẩn phòng thu',
    'Dva stereo reproduktory + systém 4 mikrofonů studiové kvality'
  ),
  [/\(giảm\s+(\d+)%\s+phản xạ ánh sáng\)/giu, '(snižuje odrazy světla o $1 %)'],
  phrase('(display):', '(displej):'),
  phrase('ánh sáng xanh thấp', 'nízké modré světlo'),
  phrase('giải pháp phần cứng', 'hardwarové řešení'),
  phrase('thân thiện với đặc điểm sinh học', 'šetrné k biologickým rytmům'),
  phrase('không nhấp nháy', 'bez blikání'),
  [
    /\((\d{4}) generation,\s*bền gấp\s+(\d+)\s+lần\)/giu,
    '(generace $1, $2x odolnější)',
  ],
  phrase(
    'Khung Titan cấp 5 siêu bền nhẹ, cấu trúc tản nhiệt nhôm tái chế 100%',
    'Titanový rám stupně 5, super pevný a lehký, chladicí struktura ze 100% recyklovaného hliníku'
  ),
  [
    /Khung viền Titanium cấp độ\s+(\d+),\s*tích hợp khe cắm bút S Pen\s*\(độ trễ\s+([\d.,]+ms)\)/giu,
    'Titanový rám stupně $1, integrovaný slot pro pero S Pen (latence $2)',
  ],
  phrase('cảm ứng lực sapphire', 'silově citlivý safír'),
  phrase('Side Power button', 'boční tlačítko napájení'),
  phrase('Chính hãng', 'oficiální'),
  [/(?<!\d)(\d+)\s+camera sau/giu, '$1 zadní fotoaparáty'],
  phrase('camera dưới màn hình', 'fotoaparát pod displejem'),
  phrase('Sau', 'zadní'),
  phrase('trước', 'přední'),

  // English values.
  phrase('Always-On display', 'Always-On displej'),
  phrase('Wide color', 'široká barevná škála'),
  phrase('wide colour', 'široká barevná škála'),
  phrase('anti-reflective coatings', 'antireflexní vrstvy'),
  phrase('anti-reflective coating', 'antireflexní vrstva'),
  phrase('oleophobic and', 'oleofobní a'),
  phrase('on both displays', 'na obou displejích'),
  [/(?<![\d,.])(\d[\d,.]*:\d+)\s+contrast/giu, 'kontrast $1'],
  [/(?<!\d)(\d+(?:\.\d+)?:\d+)\s+ratio/giu, 'poměr $1'],
  phrase('Apple Pencil (USB-C) support', 'podpora Apple Pencil (USB-C)'),
  phrase('(outer display)', '(vnější displej)'),
  phrase('(inner display)', '(vnitřní displej)'),
  // Case matters here: "Inner:" starts a value, "inner:" follows "Outer: ...;".
  [/(?<![\p{L}\p{M}])Inner:/gu, 'Vnitřní:'],
  [/(?<![\p{L}\p{M}])inner:/gu, 'vnitřní:'],
  [/(?<![\p{L}\p{M}])Outer:/gu, 'Vnější:'],
  [/(?<![\p{L}\p{M}])outer:/gu, 'vnější:'],
  [/(?<![\p{L}\p{M}])cover:/gu, 'vnější:'],
  phrase('Cover display:', 'Vnější displej:'),
  [/(?<![\p{L}\p{M}])Inner(?=\s+\d)/gu, 'Vnitřní'],
  [/(?<![\p{L}\p{M}])outer(?=\s+\d)/gu, 'vnější'],
  phrase('both', 'oba'),
  [/(?<!\d)(\d+(?:\.\d+)?)[ -]inch/giu, '$1"'],
  phrase('foldable OLED', 'skládací OLED'),
  phrase('Foldable (Folder)', 'Skládací (Folder)'),
  phrase('Foldable design in titanium', 'Skládací konstrukce z titanu'),
  phrase('wide-angle OLED', 'širokoúhlý OLED'),
  phrase('nano-texture', 'nanotextura'),
  phrase('full rectangle', 'celý obdélník'),
  phrase('(HDR peak)', '(špička HDR)'),
  phrase('(outdoor peak)', '(špička venku)'),
  phrase('(peak)', '(špička)'),
  [/;\s+rated\b/giu, '; jmenovitá'],
  phrase('nits', 'nitů'),
  [/(\d)\s+pixels\b/giu, '$1 pixelů'],
  phrase('(supported apps)', '(podporované aplikace)'),
  [
    /(?<![\p{L}\p{M}\d])(\d+)\s*%\s+in about\s+(\d+ min)/giu,
    '$1 % za zhruba $2',
  ],
  [/(?<![\p{L}\p{M}\d])(\d+%)\s+in\s+(\d+) min/giu, '$1 za $2 min'],
  [/with a (\d+W) adapter or higher/giu, 's adaptérem $1 nebo vyšším'],
  phrase('MagSafe and Qi2 wireless', 'bezdrátově MagSafe a Qi2'),
  phrase('MagSafe wireless', 'bezdrátově MagSafe'),
  phrase('Video playback', 'Přehrávání videa'),
  phrase('streamed', 'streamování'),
  phrase('typical use', 'typické použití'),
  phrase('(two cells)', '(dva články)'),
  phrase('Dust and splash resistant', 'Odolné proti prachu a stříkající vodě'),
  phrase('dust and water resistant', 'odolnost proti prachu a vodě'),
  [/\bdust\s*>\s*(\d+mm)/giu, 'prach > $1'],
  phrase('immersible', 'ponoření'),
  [
    /\(?maximum depth of (\d+ ?m) up to (\d+) minutes/giu,
    '(maximální hloubka $1 po dobu $2 minut',
  ],
  [
    /\(up to (\d+(?:\.\d+)?m) for (\d+) min\)/giu,
    '(do hloubky $1 po dobu $2 min)',
  ],
  [/up to (\d+(?:\.\d+)?m) for (\d+) min/giu, 'do hloubky $1 po dobu $2 min'],
  phrase('up to', 'až'),
  phrase('in the box', 'předinstalováno'),
  phrase('major OS updates', 'hlavních aktualizací OS'),
  [/(?<![\p{L}\p{M}\d])(\d+)-core GPU/gu, '$1jádrové GPU'],
  [/(?<![\p{L}\p{M}\d])(\d+)-core (CPU|Neural Engine)/gu, '$1jádrový $2'],
  [/(?<!\d)(\d+)-core graphics/giu, '$1jádrová grafika'],
  [/(?<![\p{L}\p{M}])dual (?=\d+jádrový)/giu, 'dvojitý '],
  phrase('Hexa-core', 'Šestijádrový'),
  phrase('Octa-core', 'Osmijádrový'),
  [
    /(?<!\d)(\d+) performance \+ (\d+) efficiency cores/giu,
    '$1 výkonná + $2 úsporná jádra',
  ],
  phrase('GHz performance', 'GHz výkonná'),
  phrase('GHz efficiency', 'GHz úsporná'),
  phrase('with Neural Accelerators', 's Neural Accelerators'),
  phrase(
    'with hardware-accelerated ray tracing',
    's hardwarově akcelerovaným ray tracingem'
  ),
  phrase(
    'hardware-accelerated ray tracing',
    'hardwarově akcelerovaný ray tracing'
  ),
  phrase('Ceramic Shield glass', 'sklo Ceramic Shield'),
  phrase('Ceramic Shield (2024) front', 'Ceramic Shield (2024) vpředu'),
  [/\b(Ceramic Shield(?: \d+)?) front\b/gu, '$1 vpředu'],
  phrase('Ceramic Shield back', 'Ceramic Shield vzadu'),
  phrase('textured matte glass back', 'texturované matné sklo vzadu'),
  [/Grade\s+(\d+)\s+Titanium frame/giu, 'titanový rám stupně $1'],
  phrase(
    'Corning Gorilla Armor glass front/back',
    'sklo Corning Gorilla Armor vpředu i vzadu'
  ),
  phrase('glass front/back', 'sklo vpředu i vzadu'),
  phrase('Glass front', 'Přední sklo'),
  phrase('plastic front', 'přední plast'),
  phrase('glass back', 'zadní sklo'),
  phrase('(folded)', '(složeno)'),
  phrase('(unfolded)', '(rozloženo)'),
  phrase('sensor-shift OIS', 'OIS s posuvem senzoru'),
  phrase(
    'second-gen OIS s posuvem senzoru',
    'OIS s posuvem senzoru 2. generace'
  ),
  phrase('second-gen', '2. generace'),
  [/(?<!\d)(\d+) degree field of view/giu, 'zorný úhel $1 stupňů'],
  phrase('from the same sensor', 'ze stejného senzoru'),
  phrase('LiDAR scanner', 'LiDAR skener'),
  phrase('multi-directional PDAF', 'vícesměrový PDAF'),
  phrase('Cinematic mode', 'Filmový režim'),
  phrase('Action mode', 'Režim Action'),
  phrase('slo-mo', 'zpomalený záběr'),
  [/(?<!\d)(\d+fps) and (?=\d)/giu, '$1 a '],
  phrase('Spatial Audio and stereo recording', 'Spatial Audio a stereo záznam'),
  phrase('stereo sound rec.', 'stereo záznam zvuku'),
  phrase('4-mic studio array', 'studiové pole 4 mikrofonů'),
  phrase('under-display FaceTime camera', 'FaceTime kamera pod displejem'),
  phrase('Adaptive True Tone LED flash', 'Adaptivní True Tone LED blesk'),
  phrase('True Tone flash', 'True Tone blesk'),
  phrase('LED flash', 'LED blesk'),
  phrase('(photo/panorama)', '(foto/panorama)'),
  phrase('Fusion Main with 2x Telephoto', 'Fusion Main s 2x Telephoto'),
  phrase('Face Recognition', 'rozpoznání obličeje'),
  phrase(
    'Ultrasonic under-display fingerprint',
    'Ultrazvukový otisk prstu pod displejem'
  ),
  phrase('Fingerprint (side-mounted)', 'Otisk prstu (na boku)'),
  phrase(
    'Fingerprint (under display, ultrasonic)',
    'Otisk prstu (pod displejem, ultrazvukový)'
  ),
  phrase('Side-mounted fingerprint sensor', 'Čtečka otisků prstů na boku'),
  phrase('AI face unlock', 'AI odemykání obličejem'),
  phrase('Touch ID (side button)', 'Touch ID (boční tlačítko)'),
  phrase('Side button with Touch ID', 'Boční tlačítko s Touch ID'),
  phrase('volume buttons', 'tlačítka hlasitosti'),
  phrase('Volume rocker', 'Kolébka hlasitosti'),
  phrase('Side Power/AI key', 'boční tlačítko napájení/AI'),
  phrase('S Pen ejector', 'vysouvač pera S Pen'),
  phrase('(TrueDepth camera)', '(kamera TrueDepth)'),
  phrase('high-g gyro', 'gyroskop high-g'),
  phrase('high dynamic range gyro', 'gyroskop s vysokým dynamickým rozsahem'),
  phrase('high-g accelerometer', 'akcelerometr high-g'),
  phrase('proximity sensor', 'senzor přiblížení'),
  phrase('four ambient light sensors', 'čtyři senzory okolního světla'),
  phrase('Virtual proximity', 'Virtuální senzor přiblížení'),
  phrase('virtual ambient light', 'virtuální senzor okolního světla'),
  phrase('electronic compass', 'elektronický kompas'),
  phrase('digital compass', 'digitální kompas'),
  phrase('accelerometer', 'akcelerometr'),
  phrase('magnetometer', 'magnetometr'),
  phrase('barometer', 'barometr'),
  phrase('compass', 'kompas'),
  phrase('proximity', 'senzor přiblížení'),
  [/(?<![\p{L}\p{M}-])gyro(?![\p{L}\p{M}-])/giu, 'gyroskop'],
  phrase('Dual-frequency GPS', 'Dvoufrekvenční GPS'),
  phrase(
    'Wi-Fi and cellular positioning',
    'určování polohy pomocí Wi-Fi a mobilní sítě'
  ),
  phrase('iBeacon microlocation', 'mikrolokace iBeacon'),
  phrase(
    '2nd-generation Apple Ultra Wideband chip',
    'čip Apple Ultra Wideband 2. generace'
  ),
  phrase('with reader mode', 's režimem čtečky'),
  phrase('with power reserve', 's rezervou energie'),
  phrase('gen2 chip', 'čip gen2'),
  phrase('via satellite', 'přes satelit'),
  phrase('via USB-C', 'přes USB-C'),
  phrase('Stereo speakers and microphones', 'Stereo reproduktory a mikrofony'),
  phrase('and Dolby Atmos playback', 'a Dolby Atmos (přehrávání)'),
  phrase('wind noise reduction', 'potlačení hluku větru'),
  phrase('High-bitrate audio support', 'Podpora audia s vysokým datovým tokem'),
  phrase('Yes, with stereo speakers', 'Ano, se stereo reproduktory'),
  phrase(
    'Dual eSIM (two eSIMs active at once, eight or more stored)',
    'Dual eSIM (dvě eSIM aktivní současně, osm a více uložených)'
  ),
  phrase('no physical SIM', 'bez fyzické SIM'),
  phrase('with a dedicated microSD slot', 's vyhrazeným slotem microSD'),
  [/with (\d+x\d+ MIMO)/giu, 's $1'],
  phrase('microSD supported', 'podpora microSD'),
  [
    /RAM expandable from (\w+) to (\w+) using storage/giu,
    'RAM rozšiřitelná z $1 na $2 pomocí úložiště',
  ],
  phrase('LPDDR4X RAM', 'RAM LPDDR4X'),
  phrase('eMMC 5.1 storage', 'úložiště eMMC 5.1'),
  phrase('(Apple N1 wireless chip)', '(bezdrátový čip Apple N1)'),
  phrase('(Apple C2 modem)', '(modem Apple C2)'),
  phrase(
    'DC dimming; TÜV Rheinland low blue light (hardware solution) and flicker-free certifications',
    'DC dimming; certifikace TÜV Rheinland: nízké modré světlo (hardwarové řešení) a bez blikání'
  ),
  // Single words and joiners, after every phrase that holds them.
  ...CS_EXTRA_LATE_PHRASES.map(([text, out]) => phrase(text, lowerFirst(out))),
  ...CS_EXTRA_LATE_RULES.map(extraRule),
  [/(?<![\p{L}\p{M}\d])Yes,\s+/gu, 'Ano, '],
];

/**
 * Lowercase words that may stay in a Czech value as they are stored: technical
 * terms and product vocabulary with no Czech form.
 */
const TECHNICAL_WORDS: ReadonlySet<string> = new Set<string>([
  // Units written in lowercase.
  'fps',
  'ppi',
  'nit',
  'bit',
  'ghz',
  'mhz',
  'khz',
  'mbps',
  'gbps',
  // Camera, chip and band terms with no Czech form.
  'dual',
  'pixel',
  'gyro',
  'ion',
  'sub',
  ...CS_EXTRA_TECHNICAL_WORDS,
]);

let csOutputWords: Set<string> | null = null;

function addAllowedWords(words: Set<string>, out: unknown): void {
  if (typeof out !== 'string') return;
  const matches = out.match(LOWER_WORD_RE);
  if (!matches) return;
  for (let i = 0; i < matches.length; i += 1) {
    const w = matches[i];
    if (w) words.add(w);
  }
}

/** Lowercase ASCII words of the Czech output side of every rule, built once. */
function allowedWords(): Set<string> {
  if (csOutputWords) return csOutputWords;
  const words = new Set<string>(TECHNICAL_WORDS);
  for (let i = 0; i < PHRASE_OUTPUTS.length; i += 1) {
    addAllowedWords(words, PHRASE_OUTPUTS[i]);
  }
  for (let i = 0; i < CS_GLOSSARY.length; i += 1) {
    addAllowedWords(words, CS_GLOSSARY[i]?.[1]);
  }
  for (let i = 0; i < CS_SPEC_REPLACEMENTS.length; i += 1) {
    addAllowedWords(words, CS_SPEC_REPLACEMENTS[i]?.[1]);
  }
  for (const month of CS_MONTH_GENITIVE.values()) {
    addAllowedWords(words, month);
  }
  csOutputWords = words;
  return words;
}

const LOWER_WORD_RE = /(?<![\p{L}\p{M}])[a-z]{3,}(?![\p{L}\p{M}])/gu;

/**
 * Vietnamese letters, or lowercase words that are neither Czech output nor a
 * known technical term (so an English word the glossary does not cover), still
 * in a value. Names ("Always-On", "Dynamic Island") and units start with a
 * capital or mix cases and are not words here.
 */
export function csSpecLeftovers(text: string): string[] {
  if (typeof text !== 'string') return [];
  const clean = sanitizeLoneSurrogates(text);
  const out: string[] = [];
  if (isVietnamese(clean)) appendItem(out, 'vi');
  if (VI_MARKER_RE.test(clean)) appendItem(out, 'vi');
  // Vietnamese words written without diacritics: the joiners ("and", "with")
  // no longer keep such a value out of the glossary.
  if (VI_ASCII_MARKER_RE.test(clean)) appendItem(out, 'vi');
  const allowed = allowedWords();
  const matches = clean.match(LOWER_WORD_RE);
  if (matches) {
    for (let i = 0; i < matches.length; i += 1) {
      const word = matches[i];
      if (word && !allowed.has(word)) appendItem(out, word);
    }
  }
  return out;
}

/** Anchors for the glossary rules written as plain regexes: [source fragment, anchor]. */
const ANCHOR_HINTS: Array<[string, string]> = [
  ['nhân', 'nhân'],
  ['tối', 'tối'],
  ['ngoài', 'ngoài'],
  ['trong', 'trong'],
  ['màn hình', 'màn hình'],
  ['gập', 'gập'],
  ['Chính', 'chính'],
  ['phụ', 'phụ'],
  ['xem', 'xem'],
  ['giờ', 'giờ'],
  ['phút', 'phút'],
  ['sạc', 'sạc'],
  ['không', 'không'],
  ['có', 'có'],
  ['bản nano', 'bản nano'],
  ['điển', 'điển'],
  ['silicon', 'silicon'],
  ['typ', 'typ'],
  ['reverse', 'reverse'],
  ['wired', 'wired'],
  ['wireless', 'wireless'],
  ['hỗ trợ', 'hỗ trợ'],
  ['cam kết', 'cam kết'],
  ['giảm', 'giảm'],
  ['camera sau', 'camera sau'],
  ['contrast', 'contrast'],
  ['ratio', 'ratio'],
  ['Inner', 'inner'],
  ['Outer', 'outer'],
  ['outer', 'outer'],
  ['inner', 'inner'],
  ['cover', 'cover'],
  ['inch', 'inch'],
  ['rated', 'rated'],
  ['pixels', 'pixels'],
  ['in about', 'in about'],
  ['adapter', 'adapter'],
  ['dust', 'dust'],
  ['maximum depth', 'maximum depth'],
  ['up to', 'up to'],
  ['-core', '-core'],
  ['dual', 'dual'],
  ['Ceramic Shield', 'ceramic shield'],
  ['Grade', 'grade'],
  ['degree', 'degree'],
  ['fps', 'fps'],
  ['gyro', 'gyro'],
  ['MIMO', 'mimo'],
  ['Yes,', 'yes,'],
  ['\\s+in\\s+', ' in '],
  ['khung viền', 'khung viền'],
];
for (const [pattern] of CS_GLOSSARY) {
  if (ANCHORS.has(pattern)) continue;
  const hit = ANCHOR_HINTS.find(([fragment]) =>
    pattern.source.includes(fragment)
  );
  if (hit) ANCHORS.set(pattern, hit[1]);
}

/** The glossary and the older Czech rules applied to `text`, covered or not. */
export function applyCsGlossary(text: string): string {
  if (typeof text !== 'string') return '';
  const clean = sanitizeLoneSurrogates(text);
  let out = clean;
  let lower = out.toLowerCase();
  for (let i = 0; i < CS_GLOSSARY.length; i += 1) {
    const rule = CS_GLOSSARY[i];
    if (!rule) continue;
    const [pattern, replacement] = rule;
    const anchor = ANCHORS.get(pattern);
    if (anchor && !lower.includes(anchor)) continue;
    const next = out.replace(pattern, replacement as string);
    if (next !== out) {
      out = next;
      lower = out.toLowerCase();
    }
  }
  for (let i = 0; i < CS_SPEC_REPLACEMENTS.length; i += 1) {
    const rule = CS_SPEC_REPLACEMENTS[i];
    if (!rule) continue;
    out = out.replace(rule[0], rule[1]);
  }
  // A value that starts with a capital still does after the rewrite.
  if (STARTS_UPPER_RE.test(clean) && STARTS_LOWER_RE.test(out)) {
    out = out.charAt(0).toUpperCase() + out.slice(1);
  }
  return out;
}

/**
 * The Czech reading of an already date-normalized spec value, or `null` when
 * the glossary does not cover all of it. A value is read whole or not at all
 * (DOS/Rate#2800): a partly covered one is never returned with a Czech phrase
 * spliced into English or Vietnamese text.
 */
export function localizeCsSpecText(text: string): string | null {
  if (typeof text !== 'string') return null;
  const out = applyCsGlossary(text);
  return csSpecLeftovers(out).length === 0 ? out : null;
}

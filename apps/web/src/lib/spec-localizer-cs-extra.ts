/*
 * Czech spec glossary, second part (DOS/Rate#2799).
 *
 * The values a sweep of the stored specs of the 30 top published phones and
 * tablets found still read in English or Vietnamese in the `cs` locale. Like
 * `spec-localizer-cs`, it is server-side data: only that file imports it, never
 * a component that ships on the product page (phone budget,
 * e2e/perf-budget.spec.ts). It is plain data, so the builders stay in
 * `spec-localizer-cs`.
 *
 * Every regex is linear: a rule that starts with a digit class has a digit
 * lookbehind, a quantifier never nests another one, and a word boundary is a
 * letter lookbehind or lookahead (DOS/Rate#2834).
 */

/** `[source text, Czech text]`, applied as a whole phrase in any case. */
export type CsExtraPhrase = readonly [string, string];

/**
 * `[pattern, replacement, anchor, words]`: the anchor is a lowercase literal the
 * text must hold. A function replacement also gives a sample of the Czech text
 * it writes, so its words count as Czech when a value is checked for leftovers.
 */
export type CsExtraRule = readonly [
  RegExp,
  string | ((...match: string[]) => string),
  string,
  string?,
];

const L = '\\p{L}\\p{M}';
const SENTENCE_END_RE = /[.!?]\s+$/;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;

/** The Czech decimal comma for a number a replacement function writes. */
const comma = (n: string): string =>
  typeof n === 'string' ? n.replace('.', ',') : '';

/** Czech genitive months, for "31 July 2033" that the month map turned into "31 Červenec 2033". */
const CS_MONTH_NOMINATIVE_TO_GENITIVE: ReadonlyMap<string, string> = new Map([
  ['leden', 'ledna'],
  ['únor', 'února'],
  ['březen', 'března'],
  ['duben', 'dubna'],
  ['květen', 'května'],
  ['červen', 'června'],
  ['červenec', 'července'],
  ['srpen', 'srpna'],
  ['září', 'září'],
  ['říjen', 'října'],
  ['listopad', 'listopadu'],
  ['prosinec', 'prosince'],
]);

const CS_LAUNCH_LOCATIVE: ReadonlyMap<string, string> = new Map([
  ['india', 'v Indii'],
  ['china', 'v Číně'],
  ['vietnam', 've Vietnamu'],
  ['malaysia', 'v Malajsii'],
  ['indonesia', 'v Indonésii'],
  ['thailand', 'v Thajsku'],
]);

/** "launched in September 2025": the English month, in the Czech locative. */
const CS_MONTH_EN_TO_LOCATIVE: ReadonlyMap<string, string> = new Map([
  ['january', 'lednu'],
  ['february', 'únoru'],
  ['march', 'březnu'],
  ['april', 'dubnu'],
  ['may', 'květnu'],
  ['june', 'červnu'],
  ['july', 'červenci'],
  ['august', 'srpnu'],
  ['september', 'září'],
  ['october', 'říjnu'],
  ['november', 'listopadu'],
  ['december', 'prosinci'],
]);

/**
 * Compounds first: values that hold "up to", "and" or "with" inside a longer
 * phrase, release and availability lines, charging lines. They run before the
 * English words of the main glossary, so "up to" is still English here.
 */
export const CS_EXTRA_EARLY_PHRASES: ReadonlyArray<CsExtraPhrase> = [
  // Availability and release lines.
  ['Available in Vietnam', 'Dostupné ve Vietnamu'],
  ['Available from', 'Dostupné od'],
  ['deliveries from', 'dodávky od'],
  ['(Vietnam: pre-order', '(Vietnam: předobjednávka'],
  ['on sale', 'v prodeji'],
  ['(Vietnam launch event)', '(uvedení ve Vietnamu)'],
  ['(Notebookcheck spec table)', '(tabulka specifikací Notebookcheck)'],
  ['(OPPO Vietnam spec page)', '(stránka specifikací OPPO Vietnam)'],
  ['(HONOR Vietnam official spec)', '(oficiální specifikace HONOR Vietnam)'],
  ['Samsung Vietnam page SKU', 'SKU ze stránky Samsung Vietnam'],
  [
    'Vietnam and other countries and regions',
    'Vietnam a ostatní země a regiony',
  ],
  ['Vietnam SKU', 'SKU pro Vietnam'],
  ['Vietnam model', 'Model pro Vietnam'],
  ['Model number', 'Číslo modelu'],
  ['suffix', 'přípona'],
  ['( lists model versions', '(verze modelů:'],
  ['and others', 'a další'],
  [
    'Giá niêm yết khi mở bán tại Việt Nam',
    'Cena při uvedení do prodeje ve Vietnamu',
  ],
  ['xem video hoặc lướt web', 'přehrávání videa nebo prohlížení webu přes'],
  ['Vietnam launch event', 'uvedení ve Vietnamu'],
  ['pre-order perks offered', 'nabízeny výhody při předobjednávce'],
  ['Hội An', 'Hoi An'],
  ['via USB Type-C', 'přes USB Type-C'],
  ['three-axis gyro', 'třiosý gyroskop'],
  ['(depth)', '(hloubka)'],
  ['spatial video', 'prostorové video'],
  ['accounting for rounded corners', 'po zohlednění zaoblených rohů'],
  ['Unfolded:', 'Rozložený:'],
  ['folded:', 'složený:'],
  ['Open:', 'Otevřený:'],
  ['closed:', 'zavřený:'],
  // Operating system.
  ['security updates until', 'aktualizace zabezpečení do'],
  ['upgradable to', 's možností upgradu na'],
  ['major Android upgrades', 'hlavních aktualizací Androidu'],
  ['OS upgrades', 'aktualizací OS'],
  ['at launch', 'při uvedení'],
  ['(at launch)', '(při uvedení)'],
  // Charging.
  ['Wired reverse charging', 'Zpětné nabíjení kabelem'],
  ['needs USB-OTG and a C-to-C cable', 'vyžaduje USB-OTG a kabel C-C'],
  ['Wired up to', 'Kabelem až'],
  ['Wired:', 'Kabelem:'],
  ['Wired USB-C', 'Kabelové USB-C'],
  ['compatible with', 'kompatibilní s'],
  ['fast wireless 15W', 'rychlé bezdrátové nabíjení 15W'],
  ['and below', 'a nižší'],
  [
    'with the MagSafe Battery for iPhone Air',
    's MagSafe Battery pro iPhone Air',
  ],
  ['with it', 's ním'],
  ['(with a PPS-compatible charger)', '(s nabíječkou kompatibilní s PPS)'],
  ['100W charger listed in the box', 'nabíječka 100W uvedena v balení'],
  ['(confirm with the seller)', '(ověřte u prodejce)'],
  ['power adapter in the box', 'napájecí adaptér v balení'],
  ['(sold separately)', '(prodává se samostatně)'],
  ['with the 45W adapter', 's adaptérem 45W'],
  [
    'hours of web surfing on Wi-Fi or video',
    'hodin prohlížení webu přes Wi-Fi nebo přehrávání videa',
  ],
  ['hours of web surfing on Wi-Fi', 'hodin prohlížení webu přes Wi-Fi'],
  ['hours of video playback', 'hodin přehrávání videa'],
  ['with AVS', 's AVS'],
  ['(rated)', '(jmenovitě)'],
  ['(typical)', '(typicky)'],
  ['(minimum)', '(minimální)'],
  ['(tiêu chuẩn)', '(standardní)'],
  ['(định mức)', '(jmenovitě)'],
  ['lên đến', 'až'],
  ['sac nhanh', 'rychlé nabíjení'],
  ['dual battery', 'dvojitá baterie'],
  ['Built-in', 'Vestavěná'],
  [
    'rechargeable lithium-polymer battery',
    'dobíjecí lithium-polymerová baterie',
  ],
  // Water and dust resistance.
  ['(fresh water up to', '(sladká voda do hloubky'],
  ['dust tight and water resistant', 'prachotěsné a odolné vodě'],
  ['stylus (S Pen) support', 'podpora stylusu (S Pen)'],
  ['lab-tested to', 'laboratorně testováno na'],
  ['drop and impact tested', 'testováno na pády a nárazy'],
  ['reliability certification', 'certifikace spolehlivosti'],
  ['ENERGY STAR certified', 'ENERGY STAR certifikováno'],
  // Camera and video.
  ['variable aperture', 'proměnná clona'],
  ['tetraprism periscope', 'tetraprismatický periskop'],
  ['tetraprism', 'tetraprisma'],
  ['periscope', 'periskop'],
  ['optical quality zoom', 'zoom v optické kvalitě'],
  ['optical-quality telephoto', 'teleobjektiv v optické kvalitě'],
  ['(depth/biometrics sensor)', '(senzor hloubky/biometrie)'],
  ['five-element lens', 'pětičlenná čočka'],
  ['autofocus with Focus Pixels', 'autofokus s Focus Pixels'],
  ['no autofocus', 'bez autofokusu'],
  ['no OIS', 'bez OIS'],
  ['auxiliary lens', 'pomocná čočka'],
  ['main camera', 'hlavní fotoaparát'],
  ['main with OIS', 'hlavní s OIS'],
  ['camera system', 'fotoaparátový systém'],
  ['(landscape)', '(na šířku)'],
  ['video recording at', 'záznam videa při'],
  ['Cinematic video stabilization', 'Filmová stabilizace videa'],
  ['(external recording)', '(externí záznam)'],
  ['(via OTA update)', '(přes OTA aktualizaci)'],
  ['Dual-LED dual-tone flash', 'Dvojitý LED blesk se dvěma tóny'],
  ['Single rear LED flash', 'Jeden zadní LED blesk'],
  ['slow-motion', 'zpomalený záběr'],
  ['slow motion', 'zpomalený záběr'],
  ['digital zoom', 'digitální zoom'],
  ['Góc siêu rộng', 'ultraširokoúhlý'],
  ['siêu rộng', 'ultraširokoúhlý'],
  ['đơn sắc', 'monochromatický'],
  ['chụp macro', 'focení makra'],
  ['truoc', 'přední'],
  ['2-in-1', '2v1'],
  // Displays.
  ['adaptive refresh rate', 'adaptivní obnovovací frekvence'],
  [
    'LED-backlit Multi-Touch display with IPS technology',
    'Multi-Touch displej s LED podsvícením a technologií IPS',
  ],
  ['(standard mode)', '(standardní režim)'],
  ['(natural mode)', '(přirozený režim)'],
  ['touch sampling', 'vzorkování dotyku'],
  ['screen-to-body ratio', 'poměr displeje k tělu'],
  ['peak brightness', 'špičkový jas'],
  ['(S Pen support)', '(podpora S Pen)'],
  ['Privacy display', 'Displej s ochranou soukromí'],
  [
    'fingerprint-resistant oleophobic coating',
    'oleofobní vrstva odolná otiskům prstů',
  ],
  ['measured diagonally as a rectangle', 'měřeno úhlopříčně jako obdélník'],
  [
    'with the USB-C to Apple Pencil Adapter',
    's adaptérem USB-C na Apple Pencil',
  ],
  ['fully laminated', 'plně laminovaný'],
  ['antireflective coating', 'antireflexní vrstva'],
  [
    'Low Blue Light (Hardware Solution), Circadian Friendly, Flicker Free (display, per)',
    'nízké modré světlo (hardwarové řešení), šetrné k cirkadiánním rytmům, bez blikání (displej)',
  ],
  // Build and design.
  ['aerospace-grade aluminum frame', 'hliníkový rám letecké třídy'],
  ['Aerospace aluminum frame', 'Hliníkový rám letecké třídy'],
  ['aerospace-grade aluminium frame', 'hliníkový rám letecké třídy'],
  [
    'Khung nhôm cấp hàng không vũ trụ (aerospace-grade aluminium frame)',
    'Hliníkový rám letecké třídy',
  ],
  ['Khung nhôm cấp hàng không vũ trụ', 'Hliníkový rám letecké třídy'],
  ['Khung nhôm hàng không', 'Hliníkový rám letecké třídy'],
  ['Khung nhôm bo cong nhẹ', 'Hliníkový rám s lehce zaoblenými hranami'],
  ['mặt lưng kính pha màu nhám', 'matné zadní sklo s barevným tónováním'],
  ['matte color-infused glass back', 'matné zadní sklo prosycené barvou'],
  ['color-infused glass back', 'zadní sklo prosycené barvou'],
  ['tinted glass back', 'tónované zadní sklo'],
  [
    '(Black, Mist Blue, Sage, Lavender)',
    '(černá, mlhavě modrá, šalvějová, levandulová)',
  ],
  ['Aluminium design', 'Hliníková konstrukce'],
  ['Aluminium unibody', 'Hliníkové unibody'],
  ['Titanium design', 'Titanová konstrukce'],
  ['(85% recycled aluminium enclosure)', '(kryt z 85 % recyklovaného hliníku)'],
  ['plastic back', 'zadní plast'],
  ['plastic frame', 'plastový rám'],
  ['Crystal Guard glass', 'sklo Crystal Guard'],
  ['(front and back)', '(vpředu i vzadu)'],
  ['(front)', '(vpředu)'],
  // Sensors and buttons.
  [
    'TrueDepth in the Center Stage front camera',
    'TrueDepth v přední kameře Center Stage',
  ],
  ['dual ambient light sensors', 'dva senzory okolního světla'],
  ['two ambient light sensors', 'dva senzory okolního světla'],
  ['ambient light sensor', 'senzor okolního světla'],
  [
    'under-display ultrasonic fingerprint sensor',
    'ultrazvuková čtečka otisků pod displejem',
  ],
  [
    'under-display optical fingerprint sensor',
    'optická čtečka otisků pod displejem',
  ],
  [
    'Under-display ultrasonic fingerprint sensor',
    'Ultrazvuková čtečka otisků pod displejem',
  ],
  [
    'Under-display optical fingerprint sensor',
    'Optická čtečka otisků pod displejem',
  ],
  [
    'under-display ultrasonic fingerprint',
    'ultrazvukový otisk prstu pod displejem',
  ],
  ['under-display optical fingerprint', 'optický otisk prstu pod displejem'],
  ['In-display fingerprint sensor', 'Čtečka otisků v displeji'],
  [
    'Fingerprint (under display, optical)',
    'Otisk prstu (pod displejem, optický)',
  ],
  ['laser autofocus', 'laserový autofokus'],
  ['laser AF', 'laserový AF'],
  ['colour temperature', 'teplota barev'],
  ['e-compass', 'e-kompas'],
  ['IR blaster', 'IR vysílač'],
  ['gyroscope', 'gyroskop'],
  ['geomagnetic', 'geomagnetický'],
  ['Gravity', 'Gravitační senzor'],
  ['Hall', 'Hallův senzor'],
  ['spectral', 'spektrální'],
  ['Infrared remote control', 'Infračervený dálkový ovladač'],
  ['Infrared port', 'Infračervený port'],
  ['Action button', 'Tlačítko Action'],
  ['Top button with Touch ID', 'Horní tlačítko s Touch ID'],
  ['(top button)', '(horní tlačítko)'],
  ['volume up/down', 'hlasitost nahoru/dolů'],
  ['magnetic connector', 'magnetický konektor'],
  // Audio.
  ['Dual speakers', 'Dva reproduktory'],
  ['Landscape stereo speakers', 'Stereo reproduktory na šířku'],
  ['volume boost', 'zesílení hlasitosti'],
  ['stereo jack', 'stereo jack'],
  ['with compatible AirPods', 's kompatibilními AirPods'],
  ['four studio-quality microphones', 'čtyři mikrofony studiové kvality'],
  ['studio-quality mics', 'mikrofony studiové kvality'],
  ['Spatial Audio recording', 'Spatial Audio záznam'],
  ['Spatial Audio playback', 'Spatial Audio přehrávání'],
  ['Loa kép Stereo hỗ trợ', 'Dva stereo reproduktory s podporou'],
  // Connectivity and SIM.
  ['2nd-gen Ultra Wideband chip', 'čip Ultra Wideband 2. generace'],
  ['(availability varies by region)', '(dostupnost se liší podle regionu)'],
  ['wireless networking chip', 'bezdrátový síťový čip'],
  ['networking technology', 'síťová technologie'],
  [
    'WLAN and mobile network positioning',
    'určování polohy pomocí WLAN a mobilní sítě',
  ],
  ['simultaneous dual band', 'souběžné dvoupásmové'],
  ['tri-band', 'třípásmový'],
  ['dual-band', 'dvoupásmový'],
  ['codecs', 'kodeky'],
  ['supports digital headphones only', 'podporuje pouze digitální sluchátka'],
  ['embedded SIM', 'vestavěná SIM'],
  ['dual eSIM supported', 'podpora dual eSIM'],
  ['eSIM not supported', 'eSIM není podporována'],
  ['(max 2 at a time)', '(max. 2 současně)'],
  ['(International)', '(mezinárodní)'],
  ['(dedicated slot)', '(vyhrazený slot)'],
  ['SmartThings supported', 'podpora SmartThings'],
  ['Samsung DeX supported', 'podpora Samsung DeX'],
  ['Samsung DeX not supported', 'bez podpory Samsung DeX'],
  ['Not supported', 'nepodporováno'],
  ['FM radio', 'FM rádio'],
  // Chip and memory.
  ['2 super cores + 4 efficiency cores', '2 super jádra + 4 úsporná jádra'],
  ['with hardware ray tracing', 's hardwarovým ray tracingem'],
  ['memory bandwidth', 'šířka pásma paměti'],
  ['for Galaxy', 'pro Galaxy'],
  ['Deca-core', 'Desetijádrový'],
  // Vietnamese key specs.
  ['nâng cấp lên', 'upgrade na'],
];

/** Regex rules that run before the English words of the main glossary. */
export const CS_EXTRA_EARLY_RULES: ReadonlyArray<CsExtraRule> = [
  [
    new RegExp(
      `(?<![${L}\\d])(\\d{1,2}) (${Array.from(CS_MONTH_NOMINATIVE_TO_GENITIVE.keys()).join('|')}) (\\d{4})(?!\\d)`,
      'giu'
    ),
    (_m, day = '', month = '', year = '') =>
      `${day}. ${CS_MONTH_NOMINATIVE_TO_GENITIVE.get(month.toLowerCase()) ?? month} ${year}`,
    ' 20',
    Array.from(CS_MONTH_NOMINATIVE_TO_GENITIVE.values()).join(' '),
  ],
  [
    /\(up to (\d+(?:\.\d+)?) m for (\d+) min\)/giu,
    (_m, depth = '', min = '') =>
      `(do hloubky ${comma(depth)} m po dobu ${min} min)`,
    'up to',
    '(do hloubky m po dobu min)',
  ],
  [
    /\(lab test: submersion up to (\d+(?:\.\d+)?) m of freshwater for up to (\d+) minutes\)/giu,
    (_m, depth = '', min = '') =>
      `(laboratorní test: ponoření do hloubky ${comma(depth)} m ve sladké vodě po dobu ${min} minut)`,
    'lab test',
    '(laboratorní test: ponoření do hloubky m ve sladké vodě po dobu minut)',
  ],
  [
    /\(sladká voda do hloubky (\d+(?:\.\d+)?) m for up to (\d+) minutes\)/giu,
    (_m, depth = '', min = '') =>
      `(sladká voda do hloubky ${comma(depth)} m po dobu ${min} minut)`,
    'sladká voda',
    '(sladká voda do hloubky m po dobu minut)',
  ],
  [
    /\((\d+) liters of fresh water per minute from all angles for (\d+) minutes\)/giu,
    '($1 litrů sladké vody za minutu ze všech úhlů po dobu $2 minut)',
    'liters',
  ],
  [
    /(?<![\p{L}\p{M}\d])(\d+)\s*%\s+in about\s+(\d+) minutes/giu,
    '$1 % za zhruba $2 minut',
    'in about',
  ],
  [
    /(?<![\p{L}\p{M}\d])[Uu]p to (\d+)% in about (\d+) minutes/giu,
    'až $1 % za zhruba $2 minut',
    'in about',
  ],
  [
    /(?<![\p{L}\p{M}\d])(\d+%)\s+in around\s+(\d+ min)/giu,
    '$1 za zhruba $2',
    'in around',
  ],
  [
    /(?<![\p{L}\p{M}\d])(\d+%)\s+in\s+~(\d+) min/giu,
    '$1 za cca $2 min',
    'in ~',
  ],
  [/with (?:a )?(\d+W\+) adapter/giu, 's adaptérem $1', 'adapter'],
  [
    /with (\d+W) adapter and (\d+A) USB-C cable/giu,
    's adaptérem $1 a kabelem $2 USB-C',
    'usb-c cable',
  ],
  [
    /\(Nano-SIM model; (\d+) mAh is the eSIM-only (US )?model(, unconfirmed)?\)/gu,
    (_m, mah = '', us = '', unconfirmed = '') =>
      `(model s Nano-SIM; ${mah} mAh je model pouze s eSIM${us ? ' pro USA' : ''}${unconfirmed ? ', nepotvrzeno' : ''})`,
    'nano-sim model',
    '(model s Nano-SIM; mAh je model pouze s eSIM pro USA, nepotvrzeno)',
  ],
  [
    /, nano-SIM \+ eSIM model; the eSIM-only model has (\d+) mAh/gu,
    ', model nano-SIM + eSIM; model pouze s eSIM má $1 mAh',
    'esim-only',
  ],
  [
    new RegExp(
      `(?<![${L}\\d])Launched in (India|China|Vietnam|Malaysia|Indonesia|Thailand) in (\\d{4}), (${Array.from(CS_MONTH_EN_TO_LOCATIVE.keys()).join('|')})`,
      'giu'
    ),
    (...m: string[]) => {
      const [, country = '', year = '', month = ''] = m;
      // The last two arguments are the match offset and the whole text.
      const rawOffset = typeof m[4] === 'number' ? m[4] : Number(m[4]);
      const offset =
        Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
      const whole = typeof m[5] === 'string' ? m[5] : '';
      const startsSentence =
        offset === 0 || SENTENCE_END_RE.test(whole.slice(0, offset));
      const text = `uvedeno ${CS_LAUNCH_LOCATIVE.get(country.toLowerCase()) ?? country} v ${CS_MONTH_EN_TO_LOCATIVE.get(month.toLowerCase()) ?? month} ${year}`;
      return startsSentence
        ? text.charAt(0).toUpperCase() + text.slice(1)
        : text;
    },
    'launched in',
    `uvedeno ${Array.from(CS_LAUNCH_LOCATIVE.values()).join(' ')} ${Array.from(CS_MONTH_EN_TO_LOCATIVE.values()).join(' ')}`,
  ],
  [
    /(?<![\p{L}\p{M}\d])1 camera sau(?![\p{L}\p{M}])/giu,
    '1 zadní fotoaparát',
    'camera sau',
  ],
  [/\(nâng cấp lên (iOS \d+)\)/gu, '(upgrade na $1)', 'nâng cấp'],
  [/\((\d{4}) generation\)/gu, '(generace $1)', 'generation'],
  [/\((\d)(?:st|nd|rd|th) generation\)/gu, '($1. generace)', 'generation'],
  [/(?<![\p{L}\p{M}\d])(\d+)-procedure/gu, '$1 postupů', 'procedure'],
  [/(?<![\p{L}\p{M}])Chính(?=\s+f\/)/gu, 'Hlavní', 'chính'],
  [/(?<!\d)(\d+) camera(?=\s+\d)/giu, '$1 fotoaparáty', 'camera'],
  [/(?<![\p{L}\p{M}])Triple (?=\d)/gu, 'Trojitý ', 'triple'],
  [/(?<![\p{L}\p{M}])Dual (?=\()/gu, 'Duální ', 'dual'],
];

/**
 * Words and short phrases, after the English words of the main glossary, most
 * specific first. A generic word is safe: a value is read whole or not at all,
 * so a leftover word still sends it back to its stored text.
 */
export const CS_EXTRA_LATE_PHRASES: ReadonlyArray<CsExtraPhrase> = [
  [
    'second-generation OIS s posuvem senzoru',
    'OIS s posuvem senzoru 2. generace',
  ],
  ['2nd-gen OIS s posuvem senzoru', 'OIS s posuvem senzoru 2. generace'],
  ['High-bitrate audio', 'Audio s vysokým datovým tokem'],
  ['Fingerprint sensor', 'Čtečka otisků prstů'],
  ['Silicon-carbon', 'Křemíko-uhlíková baterie'],
  ['supports', 'podporuje'],
  ['ambient light', 'senzor okolního světla'],
  ['fingerprint', 'otisk prstu'],
  ['side button', 'boční tlačítko'],
  ['Stereo sound', 'Stereo zvuk'],
  ['storage', 'úložiště'],
  ['adaptive', 'adaptivní'],
  ['Foldable', 'Skládací'],
  ['Flexible', 'Flexibilní'],
  ['Rear:', 'Zadní:'],
  ['Front:', 'Přední:'],
];

/**
 * Lowercase words only: the same word with a capital is part of a product name
 * ("Fusion Ultra Wide", "Dolby Digital", "Super Fast Wireless Charging") and
 * stays as it is.
 */
const lowerWord = (text: string, out: string): CsExtraRule => [
  new RegExp(
    `(?<![${L}-])${text.replace(REGEX_META_RE, '\\$&')}(?![${L}-])`,
    'gu'
  ),
  out,
  text,
];

const CS_EXTRA_LATE_WORDS: ReadonlyArray<CsExtraRule> = [
  lowerWord('ultra-wide', 'ultraširokoúhlý'),
  lowerWord('ultrawide', 'ultraširokoúhlý'),
  lowerWord('telephoto', 'teleobjektiv'),
  lowerWord('monochrome', 'monochromatický'),
  lowerWord('macro', 'makro'),
  lowerWord('wide', 'širokoúhlý'),
  lowerWord('main', 'hlavní'),
  lowerWord('chính', 'hlavní'),
  lowerWord('tele', 'teleobjektiv'),
  lowerWord('front', 'přední'),
  lowerWord('autofocus', 'autofokus'),
  lowerWord('digital', 'digitální'),
  lowerWord('light', 'světlo'),
  lowerWord('playback', 'přehrávání'),
  lowerWord('recording', 'záznam'),
  lowerWord('reverse charging', 'zpětné nabíjení'),
  lowerWord('wired', 'kabelově'),
  lowerWord('wireless', 'bezdrátově'),
  lowerWord('typical', 'typicky'),
  lowerWord('rated', 'jmenovitě'),
  lowerWord('peak', 'špička'),
  lowerWord('certified', 'certifikováno'),
];

/** Generic joiners, last: "A and B", "A or B", "with A". */
export const CS_EXTRA_LATE_RULES: ReadonlyArray<CsExtraRule> = [
  ...CS_EXTRA_LATE_WORDS,
  [/(?<![\p{L}\p{M}\d])(\d+)-core(?![\p{L}\p{M}])/gu, '$1jádrový', '-core'],
  [/\(grade (\d+)\)/giu, '(stupeň $1)', 'grade'],
  [/(?<![\p{L}\p{M}\d])(\d+)-axis OIS/gu, '$1osé OIS', '-axis'],
  [
    /(?<![\p{L}\p{M}\d])(\d[\dA-Z]*)P lens(?![\p{L}\p{M}])/gu,
    '$1P čočka',
    'p lens',
  ],
  [
    /(?<![\p{L}\p{M}\d])(\d+)-bit colour(?![\p{L}\p{M}])/giu,
    '$1bitová barva',
    'colour',
  ],
  [
    /\((\d[\d.]*) billion colours\)/giu,
    (_m, count = '') => `(${comma(count)} mld. barev)`,
    'billion',
    '(mld. barev)',
  ],
  [/(?<![\p{L}\p{M}\d.])(\d[\d.]*M) colors/giu, '$1 barev', 'colors'],
  [
    /(?<![\p{L}\p{M}\d,])(\d[\d,]*)-level auto brightness/giu,
    '$1 úrovní automatického jasu',
    'auto brightness',
  ],
  [
    /\(default (\d+ ?Hz), (\d+ ?Hz) instant\)/giu,
    '(výchozí $1, $2 okamžitě)',
    'default',
  ],
  [
    /\((\d+ ?Hz) instantaneous in Game Turbo\)/giu,
    '(okamžitě $1 ve Game Turbo)',
    'instantaneous',
  ],
  [/(?<![\p{L}\p{M}])contrast (\d[\d,.]*:\d+)/giu, 'kontrast $1', 'contrast'],
  [/(?<![\p{L}\p{M}\d])(\d+) hours(?![\p{L}\p{M}])/giu, '$1 h', 'hours'],
  [/(?<=[\p{L}\d]) at (?=\d)/gu, ' při ', ' at '],
  [/(?<=\d) or (?=\d)/gu, ' nebo ', ' or '],
  [/(?<![\p{L}\p{M}])with(?![\p{L}\p{M}])/gu, 's', 'with'],
  [/(?<![\p{L}\p{M}])and(?![\p{L}\p{M}])/gu, 'a', 'and'],
  [/(?<![\p{L}\p{M}])or(?![\p{L}\p{M}])/gu, 'nebo', 'or'],
];

/** Lowercase words that stay in a Czech value: the same word, or a term with no Czech form. */
export const CS_EXTRA_TECHNICAL_WORDS: ReadonlyArray<string> = [
  'video',
  'audio',
  'typ',
  'max',
  'min',
  'hotspot',
  'tethering',
  'auto',
  'panorama',
  'hover',
  'jack',
  // Words only a function replacement writes, so the output scan misses them.
  'model',
  // The count noun `CS_KEY_SPEC_RULES` writes: 1 jádro, 2 to 4 jádra, 5 jader.
  'jader',
  'nepotvrzeno',
  'zoom',
  'sub',
  'pro',
];

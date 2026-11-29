import type { FlagshipDeviceSeed } from './flagship-seed-data.js';
import {
  IPAD_LOCATION,
  IPAD_PRO_NEWS,
  IPAD_PRO_SPECS,
  IPAD_VIDEO_4K_60,
  MBP_SPECS,
  ipadA16,
  ipadAir,
  laptop,
  tablet,
} from './flagship-seed-sourced-wave1-tablets-laptops.js';

/**
 * Wave 2 sourced seeds, tablets and laptops (DOS/Rate#2045): the models the Rate Services
 * category census of 2026-11-29 (run 46214455900) found on 2 or more chains that still had no
 * seed, at most 20 of them, the ones on the most chains first. Spec-only, like every seed: no
 * listing, price, merchant or review. Every spec group is cited in `sources` (a whole group, or
 * a field path where one page is narrower, -> URL), manufacturer pages first.
 *
 * Same rules as Wave 1 (JOY, 2026-11-29, #1858: only sourced values stay):
 * - Bluetooth is the version only (#1955); no certification code lists; no rear camera on a
 *   laptop; no value a fetched page does not state.
 * - #2027 / #2029: a tablet key covers Wi-Fi and Wi-Fi + Cellular listings, so the `cellular`
 *   group is empty and `has_5g` is null, never false. Laptops have no cellular model, so
 *   `has_5g` is false. 4G and 5G variants stay on the separate model_keys the normalizer
 *   already produces (for example `samsung:galaxy-tab-a11:64gb` is the LTE model and the
 *   Wi-Fi model keys to `samsung:galaxy-tab-a11-wi-fi:64gb`).
 * - A model_key can cover more than one configuration. Each Apple seed states the base
 *   configuration for its storage, the one the listing titles in the census carry: the
 *   MacBook Pro M5 Pro starts at 1TB with the 15-core CPU / 16-core GPU (14 inch) or the
 *   18-core CPU / 20-core GPU (16 inch) and 24GB, the M5 Max starts at 2TB with the 18-core
 *   CPU / 32-core GPU and 36GB (Apple Newsroom, 2026-03-03). iPad Pro and iPad Air state
 *   the RAM and CPU row for their own storage; Apple publishes no RAM for the A16 iPad.
 * - Apple finish names are Apple's English ones; no `images` (Rate holds no licensed picture).
 *
 * Model keys left for a later wave (census 2026-11-29, on 2 or more chains, no seed here):
 * see the PR description of DOS/Rate#2045.
 */

const MBP_M5_PRO_MAX_NEWS =
  'https://www.apple.com/newsroom/2026/03/apple-introduces-macbook-pro-with-all-new-m5-pro-and-m5-max/';

function storageLabel(storageGb: number): string {
  return storageGb >= 1024 ? `${storageGb / 1024}TB` : `${storageGb}GB`;
}

// ---------------------------------------------------------------------------------------
// Apple tablets
// ---------------------------------------------------------------------------------------

/** iPad Pro M5: the page lists the CPU and RAM per storage (256GB/512GB vs 1TB/2TB). */
function ipadPro(size: 11 | 13, storageGb: 512 | 1024 | 2048): FlagshipDeviceSeed {
  const big = size === 13;
  const storage = storageLabel(storageGb);
  const highTier = storageGb >= 1024;
  const ramGb = highTier ? 16 : 12;
  const battery = big ? '38.99' : '31.29';
  return tablet({
    brandModelKey: `apple:ipad-pro-m5-${size}`,
    model: `iPad Pro M5 ${size} inch`,
    slugBase: `apple-ipad-pro-m5-${size}-inch`,
    storageGb,
    ramGb,
    screenInch: size,
    colors: ['Silver', 'Space Black'],
    description: `Apple iPad Pro ${size} inch (M5): Ultra Retina XDR Tandem OLED (${big ? '2752 x 2064' : '2420 x 1668'}, ProMotion 10-120Hz), chip Apple M5 (${highTier ? '10' : '9'}-core CPU, 10-core GPU) với ${ramGb}GB unified memory, Face ID, Wi-Fi 7, Bluetooth 6, ${storage}.`,
    keySpecs: {
      screen: big
        ? '13" Ultra Retina XDR Tandem OLED, 2752 x 2064, 264 ppi, 1600 nits (HDR)'
        : '11" Ultra Retina XDR Tandem OLED, 2420 x 1668, 264 ppi, 1600 nits (HDR)',
      chip: `Apple M5, ${highTier ? '10' : '9'}-core CPU, 10-core GPU`,
      camera: '12MP Wide sau; 12MP Center Stage trước',
      battery: `${battery} Wh, lên đến 10 giờ xem video hoặc lướt web Wi-Fi`,
    },
    specs: {
      availability: {
        announced: '2025, October 15',
        status: 'Available from 2025, October 22',
      },
      design: {
        dimensions: big ? '281.6 x 215.5 x 5.1 mm' : '249.7 x 177.5 x 5.3 mm',
        weight_g: big ? 579 : 444,
        biometrics: 'Face ID',
        keys: 'Top button, volume buttons, Smart Connector, magnetic connector',
      },
      display: {
        size_inch: size,
        type: 'Ultra Retina XDR, Tandem OLED; SDR 1000 nits max, XDR 1000 nits full screen and 1600 nits peak (HDR content only)',
        resolution: big ? '2752 x 2064 pixels (264 ppi)' : '2420 x 1668 pixels (264 ppi)',
        refresh_rate_hz: 120,
        ppi: 264,
        features:
          'ProMotion adaptive refresh rate from 10Hz to 120Hz, wide color (P3), True Tone, 2,000,000:1 contrast ratio, fully laminated, antireflective coating, nano-texture display glass option on 1TB and 2TB models; supports Apple Pencil Pro, Apple Pencil (USB-C) and Apple Pencil hover',
      },
      hardware: {
        chipset: 'Apple M5',
        cpu: highTier
          ? '10-core CPU (4 super + 6 efficiency cores); 16-core Neural Engine'
          : '9-core CPU (3 super + 6 efficiency cores); 16-core Neural Engine',
        gpu: '10-core GPU with Neural Accelerators and hardware-accelerated ray tracing; 153GB/s memory bandwidth',
        os: 'iPadOS',
      },
      battery: {
        type: `Built-in ${battery} Wh rechargeable lithium-polymer battery`,
        charging:
          'USB-C; 20W USB-C power adapter in the box; up to 50% in about 30 minutes with a 60W or higher USB-C adapter (sold separately); up to 10 hours of web surfing on Wi-Fi or video',
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '12 MP Wide, f/1.8, five-element lens, autofocus with Focus Pixels',
        flash: 'Adaptive True Tone flash',
        video_recording: `${IPAD_VIDEO_4K_60}; ProRes up to 4K at 30 fps; slo-mo 1080p at 120 or 240 fps`,
        front_camera:
          '12 MP Center Stage (landscape), f/2.0, TrueDepth, 1080p HD video at 25, 30 or 60 fps, Retina Flash',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be) with 2x2 MIMO, simultaneous dual band',
        usb: 'Thunderbolt / USB 4 (up to 40Gb/s), USB 3 (up to 10Gb/s), DisplayPort',
        sensors:
          'Face ID, LiDAR Scanner, three-axis gyro, accelerometer, barometer, ambient light sensors',
        location: IPAD_LOCATION,
        other: 'Apple N1 wireless networking chip; Thread networking technology',
      },
      multimedia: { loudspeaker: 'Four-speaker audio' },
    },
    sources: {
      availability: IPAD_PRO_NEWS,
      design: IPAD_PRO_SPECS,
      display: IPAD_PRO_SPECS,
      hardware: IPAD_PRO_SPECS,
      battery: IPAD_PRO_SPECS,
      camera: IPAD_PRO_SPECS,
      connectivity: IPAD_PRO_SPECS,
      multimedia: IPAD_PRO_SPECS,
    },
    aliases: [
      `Apple iPad Pro M5 ${size} inch Wi-Fi ${storage}`,
      `iPad Pro M5 ${size} inch ${storage}`,
      `Máy tính bảng iPad Pro M5 ${size} inch ${storage}`,
    ],
  });
}

// ---------------------------------------------------------------------------------------
// Apple laptops
// ---------------------------------------------------------------------------------------

interface MbpChip {
  readonly keyPart: 'm5-pro' | 'm5-max';
  readonly label: 'M5 Pro' | 'M5 Max';
  readonly cpu: string;
  readonly cpuShort: string;
  readonly gpuCores: number;
  readonly ramGb: number;
  readonly bandwidth: string;
}

const M5_PRO_14: MbpChip = {
  keyPart: 'm5-pro',
  label: 'M5 Pro',
  cpu: '15-core CPU (5 super cores + 10 performance cores); 16-core Neural Engine',
  cpuShort: '15-core CPU',
  gpuCores: 16,
  ramGb: 24,
  bandwidth: '307GB/s',
};
const M5_PRO_16: MbpChip = {
  ...M5_PRO_14,
  cpu: '18-core CPU (6 super cores + 12 performance cores); 16-core Neural Engine',
  cpuShort: '18-core CPU',
  gpuCores: 20,
};
const M5_MAX: MbpChip = {
  keyPart: 'm5-max',
  label: 'M5 Max',
  cpu: '18-core CPU (6 super cores + 12 performance cores); 16-core Neural Engine',
  cpuShort: '18-core CPU',
  gpuCores: 32,
  ramGb: 36,
  bandwidth: '460GB/s',
};

/** 14- and 16-inch MacBook Pro with M5 Pro or M5 Max, base configuration for the storage. */
function macbookPro(size: 14 | 16, chip: MbpChip, storageGb: 1024 | 2048): FlagshipDeviceSeed {
  const big = size === 16;
  const storage = storageLabel(storageGb);
  const isMax = chip.keyPart === 'm5-max';
  const battery = big ? '100' : '72.4';
  const videoHours = big ? (isMax ? 22 : 24) : isMax ? 20 : 22;
  const webHours = big ? (isMax ? 16 : 17) : isMax ? 13 : 14;
  const adapter = big
    ? '140W USB-C Power Adapter'
    : chip.cpuShort === '15-core CPU'
      ? '70W USB-C Power Adapter'
      : '96W USB-C Power Adapter';
  const screen = big ? 16.2 : 14.2;
  const chipLine = `${chip.label} (${chip.cpuShort} / ${chip.gpuCores}-core GPU)`;
  const weightG = big ? (isMax ? 2150 : 2140) : isMax ? 1620 : 1600;
  return laptop({
    brandModelKey: `apple:macbook-pro-${chip.keyPart}-${size}`,
    model: `MacBook Pro ${chip.label} ${size} inch`,
    slugBase: `apple-macbook-pro-${chip.keyPart}-${size}-inch`,
    storageGb,
    ramGb: chip.ramGb,
    screenInch: screen,
    colors: ['Space Black', 'Silver'],
    description: `Apple MacBook Pro ${screen} inch chip ${chip.label} (${chip.cpuShort}, ${chip.gpuCores}-core GPU), ${chip.ramGb}GB unified memory, ${storage} SSD, Liquid Retina XDR ProMotion, Wi-Fi 7, Bluetooth 6, lên đến ${videoHours} giờ xem video.`,
    keySpecs: {
      screen: big
        ? '16.2" Liquid Retina XDR (3456 x 2234, 254 ppi, 1600 nits HDR)'
        : '14.2" Liquid Retina XDR (3024 x 1964, 254 ppi, 1600 nits HDR)',
      chip: `Apple ${chipLine}`,
      battery: `${battery} Wh (lên đến ${videoHours} giờ xem video, ${webHours} giờ lướt web)`,
    },
    specs: {
      availability: {
        announced: '2026, March 3',
        status: 'Available from 2026, March 11 (pre-orders from 2026, March 4)',
      },
      design: {
        dimensions: big ? '355.7 x 248.1 x 16.8 mm' : '312.6 x 221.2 x 15.5 mm',
        weight_g: weightG,
        biometrics: 'Touch ID',
        keys: 'Backlit Magic Keyboard (78 ANSI or 79 ISO keys, 12 full-height function keys) with Touch ID; Force Touch trackpad',
      },
      display: {
        size_inch: screen,
        type: 'Liquid Retina XDR; XDR brightness up to 1000 nits sustained full screen, 1600 nits peak (HDR content only); SDR brightness up to 1000 nits (outdoor); 1,000,000:1 contrast ratio',
        resolution: big
          ? '3456 x 2234 native resolution at 254 pixels per inch'
          : '3024 x 1964 native resolution at 254 pixels per inch',
        refresh_rate_hz: 120,
        ppi: 254,
        features:
          'ProMotion adaptive refresh rates up to 120Hz, 1 billion colors, P3 wide color gamut, True Tone, nano-texture display option',
      },
      hardware: {
        chipset: `Apple ${chip.label}`,
        cpu: chip.cpu,
        gpu: `${chip.gpuCores}-core GPU with Neural Accelerators and hardware-accelerated ray tracing; ${chip.bandwidth} memory bandwidth`,
        os: 'macOS',
      },
      battery: {
        type: `Built-in ${battery} Wh lithium-polymer battery`,
        charging: `${adapter} and USB-C to MagSafe 3 cable in the box; fast-charge capable with a ${big ? '140W' : '96W'} or higher USB PD power source; up to ${videoHours} hours video streaming, up to ${webHours} hours wireless web`,
      },
      camera: {
        front_camera: '12MP Center Stage camera with support for Desk View',
        video_recording: '1080p HD video recording',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be)',
        usb: 'Three Thunderbolt 5 (USB-C) ports (up to 120Gb/s, USB 4, DisplayPort), HDMI port, MagSafe 3 port, SDXC card slot',
        sensors: 'Touch ID, ambient light sensor',
        other: 'Apple N1 wireless networking chip; Thread networking technology',
      },
      multimedia: {
        loudspeaker: 'High-fidelity six-speaker sound system with force-cancelling woofers',
        headphone_jack_35mm: true,
        audio_features:
          'Spatial Audio with Dolby Atmos on built-in speakers; studio-quality three-mic array; 3.5 mm headphone jack with high-impedance support; HDMI multichannel audio output',
      },
    },
    sources: {
      availability: MBP_M5_PRO_MAX_NEWS,
      design: MBP_SPECS,
      display: MBP_SPECS,
      hardware: MBP_SPECS,
      battery: MBP_SPECS,
      camera: MBP_SPECS,
      connectivity: MBP_SPECS,
      multimedia: MBP_SPECS,
    },
    aliases: [
      `Apple MacBook Pro ${size} inch ${chip.label} ${chip.cpuShort.replace('-core CPU', 'CPU')} ${chip.gpuCores}GPU ${chip.ramGb}GB/${storage}`,
      `MacBook Pro ${chip.label} ${size} inch ${storage}`,
      `Laptop Apple MacBook Pro ${chip.label} ${size} inch ${storage}`,
    ],
  });
}

// ---------------------------------------------------------------------------------------
// Samsung and Xiaomi tablets
// ---------------------------------------------------------------------------------------

/**
 * Non-Apple tablets of Wave 2: sourced, spec-only seeds for 8 census keys, researched 2026-11-30. Spec-only like every seed: no price, listing, rating, expert field,
 * `images: []`, no min_price. Source order per group: samsung.com/vn or mi.com/vn first, then
 * the manufacturer's global press pages (news.samsung.com, samsungmobilepress.com, mi.com/global),
 * then Notebookcheck. GSMArena and the Samsung/Xiaomi global product pages were not usable
 * (GSMArena serves a Turnstile check, samsung.com/global/galaxy/<model>/specs/ returns 404), so
 * no GSMArena URL is cited. Every URL below was fetched with HTTP 200 and the value was read on it.
 *
 * Written (8 of 8): samsung:galaxy-tab-a11:64gb, samsung:galaxy-tab-s10-fe:128gb,
 * samsung:galaxy-tab-a11-plus:128gb, samsung:galaxy-tab-a11-plus:256gb,
 * samsung:galaxy-tab-s10-lite:128gb, samsung:galaxy-tab-s11:128gb, xiaomi:redmi-pad-2-pro:128gb,
 * samsung:galaxy-tab-s12-plus:256gb (samsung.com/vn sells it, SM-X846B 5G and SM-X840N Wi-Fi, and
 * the Samsung global press release carries a full specification table, so it is not skipped).
 *
 * Rules applied to all (JOY, #1858, #1955, #2027, #2029):
 * - `has_5g: null` everywhere; `cellular: {}` everywhere, its source entry points at the hardware
 *   source. No bands, SIM or network technology anywhere, no 5G text. The A11 key is the LTE
 *   variant (a Wi-Fi title keys to samsung:galaxy-tab-a11-wi-fi:64gb), so it says "LTE" only in
 *   its name and carries no cellular value; it has no 5G text at all.
 * - Bluetooth is the version only. No Bluetooth profile lists, no certification lists.
 * - `regulatory` carries only what a page states: the Samsung Vietnam SKU code of the page used
 *   (the samsung.com/vn SAR heading is empty), and for the Redmi the TÜV Rheinland display
 *   certifications on mi.com/vn. Every seed carries availability, design, display, hardware,
 *   battery, camera, connectivity, cellular (empty), multimedia and regulatory. The Redmi
 *   camera group states both rear cameras, see below.
 * - Left out because no fetched page states them (or the key spans variants that differ): weight
 *   wherever the Wi-Fi and 5G weights differ (S10 FE 497/500 g, S11 469/471 g, A11+ 477/482 g,
 *   S12+ 553/555 g, Redmi 610/600 g), so only A11 (LTE only, 337 g) and S10 Lite (524 g for both
 *   Wi-Fi and 5G, Samsung Mobile Press) carry weight_g; SAR; FCC; prices; display PPI except where
 *   the page prints it (Redmi 249); headphone jack where the page prints "USB Type-C" in its
 *   Earjack row (S10 FE, S10 Lite, S11, S12+); the A11+ IP52 rating (only on the US release table).
 * - Where sources disagree: A11+ chipset is "MediaTek MT8775" per Samsung's own newsrooms (US and
 *   India), Notebookcheck says Dimensity 7300, so Samsung's value is used. The A11 display type is
 *   "TFT" per samsung.com/vn (Notebookcheck says IPS). S11 Bluetooth is 5.4 per samsung.com/vn.
 *
 * Per-seed caveats:
 * - A11 64GB: samsung.com/vn only has the 8GB/128GB LTE SKU page (SM-X135GZAEXEV), whose FAQ states
 *   the second option "4 GB RAM + 64 GB", so ram_gb 4 and all shared specs come from that page.
 *   The 64GB LTE weight 337 g is the page weight (Notebookcheck confirms 337 g for LTE).
 * - S10 FE 128GB: ram_gb 8 from the samsung.com/vn Wi-Fi SKU (SM-X520NLBAXXV) and the global
 *   release ("8 GB + 128 GB"). samsung.com/vn lists the 5G SKU only as 12GB/256GB, so an 8GB 5G
 *   128GB listing is not shown on the Vietnam site.
 * - A11+ 128GB and 256GB: samsung.com/vn pages are the 128GB SKUs (5G SM-X236B and Wi-Fi
 *   SM-X230N); the FAQ states the 6GB/128GB and 8GB/256GB options, so the 256GB seed takes its
 *   shared specs from the same pages and its RAM from that FAQ and the Samsung India newsroom.
 * - S10 Lite 128GB: ram_gb 6 (samsung.com/vn and Samsung Mobile Press: 6GB+128GB). The display
 *   brightness is not stated on any fetched page. The "13 MP rear / 12 MP front" row in the
 *   Mobile Press table contradicts the rows above it and samsung.com/vn (8MP/5MP), so the 8MP/5MP
 *   values are used.
 * - S11 128GB: all samsung.com/vn and global S11 options are 12GB RAM. Wi-Fi 128GB page
 *   (SM-X730NZAAXXV) used for the shared specs. Aliases avoid "Wifi" titles because they would key
 *   differently when written "Wi-Fi".
 * - Redmi Pad 2 Pro 128GB: mi.com/vn has separate Wi-Fi and 5G pages that DIFFER in rear camera
 *   (8MP vs 13MP), its video recording, weight (610 vs 600 g) and colours (Wi-Fi has Tim oai
 *   huong). The camera group states both rear cameras, each labelled with its model (both pages
 *   are cited); weight is omitted; the colours are the union; dimensions and everything else are
 *   identical on both pages. No Xiaomi page states the announcement date: it is the Notebookcheck
 *   launch article (published 2025-09-24).
 * - S12+ 256GB: 5G SM-X846B page used; the Wi-Fi SM-X840N page differs only in weight (553 vs 555).
 *   Charging is "up to 45W wired" per the samsung.com/vn FAQ and the global release.
 */

// samsung.com/vn product pages (HTTP 200)
const VN_A11_LTE =
  'https://www.samsung.com/vn/tablets/galaxy-tab-a/galaxy-tab-a11-gray-128gb-sm-x135gzaexev/';
const VN_A11P_5G =
  'https://www.samsung.com/vn/tablets/galaxy-tab-a/galaxy-tab-a11-plus-gray-128gb-5g-sm-x236bzaaxxv/';
const VN_A11P_WIFI =
  'https://www.samsung.com/vn/tablets/galaxy-tab-a/galaxy-tab-a11-plus-gray-128gb-wi-fi-sm-x230nzaaxxv/';
const VN_S10FE_WIFI =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s10-fe-blue-128gb-sm-x520nlbaxxv/';
const VN_S10L_WIFI =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s10-lite-gray-128gb-sm-x400nzaaxxv/';
const VN_S11_WIFI =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s11-gray-128gb-sm-x730nzaaxxv/';
const VN_S12P_5G =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s12-plus-5g-gray-256gb-sm-x846bzaaxxv/';
// mi.com/vn product page (HTTP 200)
const MI_VN_PAD2PRO = 'https://www.mi.com/vn/product/redmi-pad-2-pro/specs/';
const MI_VN_PAD2PRO_5G = 'https://www.mi.com/vn/product/redmi-pad-2-pro-5g/specs/';
// Manufacturer global press pages (HTTP 200)
const NEWS_S10FE =
  'https://news.samsung.com/global/galaxy-tab-s10-fe-series-brings-intelligent-experiences-to-the-forefront-with-premium-versatile-design';
const NEWS_S11 =
  'https://news.samsung.com/global/meet-samsung-galaxy-tab-s11-series-packing-everything-you-expect-from-a-premium-tablet';
const NEWS_S12 =
  'https://news.samsung.com/global/samsung-introduces-galaxy-tab-s12-series-the-ultimate-productivity-powerhouse-built-for-growth';
const NEWS_S10L =
  'https://samsungmobilepress.com/articles/galaxy-tab-s10-lite-a-value-packed-tablet-for-everyday-needs';
const SMP_S10L = 'https://www.samsungmobilepress.com/media-assets/galaxy-tab-s10-lite?tab=specs';
const NEWS_A11P_US =
  'https://news.samsung.com/us/samsung-welcomes-galaxy-a17-5g-galaxy-tab-a11-galaxy-ecosystem/';
const NEWS_A11P_IN =
  'https://news.samsung.com/in/samsung-india-launches-galaxy-tab-a11-to-deliver-smarter-experiences-across-work-learning-and-entertainment';
// Notebookcheck (HTTP 200)
const NBC_A11_NEWS =
  'https://www.notebookcheck.net/Galaxy-Tab-A11-Samsung-launches-8-7-inch-Android-tablet-for-146.1122121.0.html';
const NBC_A11_REVIEW = 'https://www.notebookcheck.net/Samsung-Galaxy-Tab-A11.1176825.0.html';
const NBC_PAD2PRO_LAUNCH =
  'https://www.notebookcheck.net/Xiaomi-launches-Redmi-Pad-2-Pro-with-optional-5G-joined-by-battery-and-performance-upgrades.1122116.0.html';

const SAMSUNG_STORAGE_EXPANSION = 'microSD up to 2TB';
const LOCATION = 'GPS, Glonass, Beidou, Galileo, QZSS';
const WLAN_AX = 'Wi-Fi 6 (802.11a/b/g/n/ac/ax 2.4GHz+5GHz, HE80, MIMO, 1024-QAM), Wi-Fi Direct';
const WLAN_6E =
  'Wi-Fi 6E (802.11a/b/g/n/ac/ax 2.4GHz+5GHz+6GHz, HE160, MIMO, 1024-QAM), Wi-Fi Direct';

const NON_APPLE_TABLET_SEEDS: FlagshipDeviceSeed[] = [
  // ---------------------------------------------------------------------------------------
  // 1. Samsung Galaxy Tab A11 LTE 4GB/64GB
  // ---------------------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Samsung',
    model: 'Galaxy Tab A11 LTE',
    variant_name: '64GB',
    model_key: 'samsung:galaxy-tab-a11:64gb',
    name: 'Samsung Galaxy Tab A11 LTE 64GB',
    slug: 'samsung-galaxy-tab-a11-lte-64gb',
    description:
      'Samsung Galaxy Tab A11 LTE 4GB/64GB: màn hình TFT 8.7 inch 1340 x 800 tần số quét 90Hz, chip MediaTek Helio G99, camera sau 8MP, camera trước 5MP, pin 5100 mAh, loa kép chuẩn Dolby.',
    ram_gb: 4,
    storage_gb: 64,
    screen_size_inch: 8.7,
    battery_mah: 5100,
    has_5g: null,
    colors: ['Xám', 'Bạc'],
    images: [],
    key_specs: {
      screen: '8.7" TFT WXGA+ 1340 x 800, 90Hz',
      chip: 'MediaTek Helio G99',
      ram: '4GB',
      storage: '64GB',
      camera: '8MP sau; 5MP trước',
      battery: '5100 mAh',
    },
    specifications: {
      availability: {
        announced: '2025, September',
        status: 'Available. Launched in India in 2025, September',
      },
      design: {
        dimensions: '211.0 x 124.7 x 8.0 mm',
        weight_g: 337,
        colors: ['Xám', 'Bạc'],
      },
      display: {
        size_inch: 8.7,
        type: 'TFT, 16M colors',
        resolution: '1340 x 800 pixels (WXGA+)',
        refresh_rate_hz: 90,
      },
      hardware: {
        chipset: 'MediaTek Helio G99 (6 nm)',
        cpu: 'Octa-core (2.2GHz, 2GHz)',
        ram_gb: 4,
        storage_gb: 64,
        storage_expansion: SAMSUNG_STORAGE_EXPANSION,
        os: 'Android 15, One UI 7 (at launch)',
      },
      battery: {
        capacity_mah: 5100,
        type: '5100 mAh (typical), non-removable',
        charging: '15W via USB Type-C',
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '8 MP, autofocus',
        video_recording: 'FHD (1920 x 1080) @30fps',
        front_camera: '5 MP',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 5 (802.11a/b/g/n/ac 2.4GHz+5GHz, VHT80), Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, geomagnetic, light, proximity',
        location: LOCATION,
        nfc: false,
      },
      cellular: {},
      regulatory: {
        certifications: 'Samsung Vietnam page SKU SM-X135GZAEXEV (LTE)',
      },
      multimedia: {
        loudspeaker: 'Dual speakers (1.0W), Dolby',
        headphone_jack_35mm: true,
      },
    },
    sources: {
      availability: NBC_A11_NEWS,
      'availability.announced': NBC_A11_REVIEW,
      design: VN_A11_LTE,
      display: VN_A11_LTE,
      hardware: VN_A11_LTE,
      'hardware.chipset': NBC_A11_REVIEW,
      'hardware.os': NBC_A11_NEWS,
      battery: VN_A11_LTE,
      'battery.charging': NBC_A11_NEWS,
      camera: VN_A11_LTE,
      connectivity: VN_A11_LTE,
      cellular: VN_A11_LTE,
      regulatory: VN_A11_LTE,
      multimedia: VN_A11_LTE,
    },
    aliases: [
      'Samsung Galaxy Tab A11 LTE 4GB/64GB',
      'Máy tính bảng Samsung Galaxy Tab A11 LTE 4GB/64GB',
      'Samsung Galaxy Tab A11 4G 64GB',
    ],
  },

  // ---------------------------------------------------------------------------------------
  // 2. Samsung Galaxy Tab S10 FE 8GB/128GB
  // ---------------------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Samsung',
    model: 'Galaxy Tab S10 FE',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-tab-s10-fe:128gb',
    name: 'Samsung Galaxy Tab S10 FE 128GB',
    slug: 'samsung-galaxy-tab-s10-fe-128gb',
    description:
      'Samsung Galaxy Tab S10 FE 8GB/128GB: màn hình LCD 10.9 inch 2304 x 1440 tần số quét 90Hz, chip Exynos 1580, camera sau 13MP, pin 8000 mAh sạc 45W, kháng nước bụi IP68, kèm bút S Pen.',
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 10.9,
    battery_mah: 8000,
    has_5g: null,
    colors: ['Xám', 'Bạc', 'Xanh Dương'],
    images: [],
    key_specs: {
      screen: '10.9" LCD WUXGA+ 2304 x 1440, 90Hz, 600 nits (800 nits HBM)',
      chip: 'Exynos 1580',
      ram: '8GB',
      storage: '128GB',
      camera: '13MP sau; 12MP trước',
      battery: '8000 mAh, sạc 45W',
    },
    specifications: {
      availability: {
        announced: '2025, April 2',
        status: 'Available from 2025, April 3 in select markets',
      },
      design: {
        dimensions: '254.3 x 165.8 x 6.0 mm',
        resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
        biometrics: 'Fingerprint (power key)',
        colors: ['Xám', 'Bạc', 'Xanh Dương'],
      },
      display: {
        size_inch: 10.9,
        type: 'LCD (TFT), 16M colors, up to 90Hz, 600 nits (800 nits in high brightness mode)',
        resolution: '2304 x 1440 pixels (WUXGA+)',
        refresh_rate_hz: 90,
        features: 'Vision Booster; S Pen supported, S Pen in box',
      },
      hardware: {
        chipset: 'Exynos 1580',
        cpu: 'Octa-core (2.9GHz, 2.6GHz, 1.9GHz)',
        ram_gb: 8,
        storage_gb: 128,
        storage_expansion: SAMSUNG_STORAGE_EXPANSION,
        os: 'Android 15',
      },
      battery: {
        capacity_mah: 8000,
        type: '8000 mAh (typical), non-removable; video playback up to 20 h',
        charging: '45W wired (45W adapter sold separately)',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '13 MP, autofocus',
        video_recording: 'UHD 4K (3840 x 2160) @30fps',
        front_camera: '12 MP ultra-wide',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: WLAN_AX,
        usb: 'USB 2.0',
        sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, Hall, light',
        location: LOCATION,
        nfc: false,
      },
      cellular: {},
      regulatory: {
        certifications: 'Samsung Vietnam page SKU SM-X520NLBAXXV (Wi-Fi)',
      },
      multimedia: {
        loudspeaker: 'Dual speakers',
      },
    },
    sources: {
      availability: NEWS_S10FE,
      design: VN_S10FE_WIFI,
      'design.dimensions': NEWS_S10FE,
      'design.biometrics': NEWS_S10FE,
      display: VN_S10FE_WIFI,
      hardware: VN_S10FE_WIFI,
      'hardware.ram_gb': NEWS_S10FE,
      'hardware.os': NEWS_S10FE,
      battery: VN_S10FE_WIFI,
      'battery.charging': NEWS_S10FE,
      'battery.fast_charging_w': NEWS_S10FE,
      camera: VN_S10FE_WIFI,
      connectivity: VN_S10FE_WIFI,
      cellular: VN_S10FE_WIFI,
      regulatory: VN_S10FE_WIFI,
      multimedia: NEWS_S10FE,
    },
    aliases: [
      'Samsung Galaxy Tab S10 FE Wifi 8GB/128GB',
      'Samsung Galaxy Tab S10 FE 5G 8GB/128GB',
      'Máy tính bảng Samsung Galaxy Tab S10 FE 128GB',
    ],
  },

  // ---------------------------------------------------------------------------------------
  // 3. Samsung Galaxy Tab A11 Plus 6GB/128GB
  // ---------------------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Samsung',
    model: 'Galaxy Tab A11 Plus',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-tab-a11-plus:128gb',
    name: 'Samsung Galaxy Tab A11 Plus 128GB',
    slug: 'samsung-galaxy-tab-a11-plus-128gb',
    description:
      'Samsung Galaxy Tab A11 Plus 6GB/128GB: màn hình TFT 11 inch 1920 x 1200 tần số quét 90Hz, chip MediaTek MT8775, camera sau 8MP, camera trước 5MP, pin 7040 mAh sạc nhanh 25W, 4 loa chuẩn Dolby.',
    ram_gb: 6,
    storage_gb: 128,
    screen_size_inch: 11,
    battery_mah: 7040,
    has_5g: null,
    colors: ['Xám', 'Bạc'],
    images: [],
    key_specs: {
      screen: '11" TFT WUXGA 1920 x 1200, 90Hz',
      chip: 'MediaTek MT8775',
      ram: '6GB',
      storage: '128GB',
      camera: '8MP sau; 5MP trước',
      battery: '7040 mAh, sạc nhanh 25W',
    },
    specifications: {
      availability: {
        status: 'Available from 2025, November 28 (Samsung India)',
      },
      design: {
        dimensions: '257.1 x 168.7 x 6.9 mm',
        colors: ['Xám', 'Bạc'],
      },
      display: {
        size_inch: 11,
        type: 'TFT LCD, 16M colors, 90Hz, 480 nits',
        resolution: '1920 x 1200 pixels (WUXGA)',
        refresh_rate_hz: 90,
      },
      hardware: {
        chipset: 'MediaTek MT8775 (4 nm)',
        cpu: 'Octa-core (2.5GHz, 2GHz)',
        ram_gb: 6,
        storage_gb: 128,
        storage_expansion: SAMSUNG_STORAGE_EXPANSION,
        os: 'Android 16',
      },
      battery: {
        capacity_mah: 7040,
        type: '7040 mAh (typical), non-removable; video playback up to 15 h',
        charging: 'Super Fast Charging 25W',
        fast_charging_w: 25,
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '8 MP, autofocus',
        video_recording: 'FHD (1920 x 1080) @30fps',
        front_camera: '5 MP',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 5 (802.11a/b/g/n/ac 2.4GHz+5GHz, VHT80), Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, gyro, geomagnetic, Hall, light',
        location: LOCATION,
        nfc: false,
      },
      cellular: {},
      regulatory: {
        certifications: 'Samsung Vietnam page SKU SM-X236BZAAXXV (5G)',
      },
      multimedia: {
        loudspeaker: '4 speakers (1.2W), Dolby',
        headphone_jack_35mm: true,
      },
    },
    sources: {
      availability: NEWS_A11P_IN,
      design: VN_A11P_5G,
      display: VN_A11P_5G,
      'display.type': NEWS_A11P_US,
      hardware: VN_A11P_5G,
      'hardware.chipset': NEWS_A11P_IN,
      'hardware.os': NEWS_A11P_US,
      battery: VN_A11P_5G,
      camera: VN_A11P_5G,
      connectivity: VN_A11P_5G,
      cellular: VN_A11P_5G,
      regulatory: VN_A11P_5G,
      multimedia: VN_A11P_5G,
    },
    aliases: [
      'Samsung Galaxy Tab A11 Plus 5G - 6GB/128GB',
      'Samsung Galaxy Tab A11 Plus Wi-Fi 6GB/128GB',
      'Máy tính bảng Samsung Galaxy Tab A11 Plus 128GB',
    ],
  },

  // ---------------------------------------------------------------------------------------
  // 4. Samsung Galaxy Tab A11 Plus 8GB/256GB
  // ---------------------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Samsung',
    model: 'Galaxy Tab A11 Plus',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-tab-a11-plus:256gb',
    name: 'Samsung Galaxy Tab A11 Plus 256GB',
    slug: 'samsung-galaxy-tab-a11-plus-256gb',
    description:
      'Samsung Galaxy Tab A11 Plus 8GB/256GB: màn hình TFT 11 inch 1920 x 1200 tần số quét 90Hz, chip MediaTek MT8775, camera sau 8MP, camera trước 5MP, pin 7040 mAh sạc nhanh 25W, 4 loa chuẩn Dolby.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 11,
    battery_mah: 7040,
    has_5g: null,
    colors: ['Xám', 'Bạc'],
    images: [],
    key_specs: {
      screen: '11" TFT WUXGA 1920 x 1200, 90Hz',
      chip: 'MediaTek MT8775',
      ram: '8GB',
      storage: '256GB',
      camera: '8MP sau; 5MP trước',
      battery: '7040 mAh, sạc nhanh 25W',
    },
    specifications: {
      availability: {
        status: 'Available from 2025, November 28 (Samsung India)',
      },
      design: {
        dimensions: '257.1 x 168.7 x 6.9 mm',
        colors: ['Xám', 'Bạc'],
      },
      display: {
        size_inch: 11,
        type: 'TFT LCD, 16M colors, 90Hz, 480 nits',
        resolution: '1920 x 1200 pixels (WUXGA)',
        refresh_rate_hz: 90,
      },
      hardware: {
        chipset: 'MediaTek MT8775 (4 nm)',
        cpu: 'Octa-core (2.5GHz, 2GHz)',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: SAMSUNG_STORAGE_EXPANSION,
        os: 'Android 16',
      },
      battery: {
        capacity_mah: 7040,
        type: '7040 mAh (typical), non-removable; video playback up to 15 h',
        charging: 'Super Fast Charging 25W',
        fast_charging_w: 25,
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '8 MP, autofocus',
        video_recording: 'FHD (1920 x 1080) @30fps',
        front_camera: '5 MP',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 5 (802.11a/b/g/n/ac 2.4GHz+5GHz, VHT80), Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, gyro, geomagnetic, Hall, light',
        location: LOCATION,
        nfc: false,
      },
      cellular: {},
      regulatory: {
        certifications: 'Samsung Vietnam page SKUs SM-X236BZAAXXV (5G) and SM-X230NZAAXXV (Wi-Fi)',
      },
      multimedia: {
        loudspeaker: '4 speakers (1.2W), Dolby',
        headphone_jack_35mm: true,
      },
    },
    sources: {
      availability: NEWS_A11P_IN,
      design: VN_A11P_5G,
      display: VN_A11P_5G,
      'display.type': NEWS_A11P_US,
      hardware: VN_A11P_5G,
      'hardware.ram_gb': VN_A11P_WIFI,
      'hardware.chipset': NEWS_A11P_IN,
      'hardware.os': NEWS_A11P_US,
      battery: VN_A11P_5G,
      camera: VN_A11P_5G,
      connectivity: VN_A11P_5G,
      cellular: VN_A11P_5G,
      regulatory: VN_A11P_5G,
      multimedia: VN_A11P_5G,
    },
    aliases: [
      'Samsung Galaxy Tab A11 Plus Wi-Fi 8GB/256GB',
      'Samsung Galaxy Tab A11 Plus 5G 8GB/256GB',
      'Máy tính bảng Samsung Galaxy Tab A11 Plus 256GB',
    ],
  },

  // ---------------------------------------------------------------------------------------
  // 5. Samsung Galaxy Tab S10 Lite 6GB/128GB
  // ---------------------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Samsung',
    model: 'Galaxy Tab S10 Lite',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-tab-s10-lite:128gb',
    name: 'Samsung Galaxy Tab S10 Lite 128GB',
    slug: 'samsung-galaxy-tab-s10-lite-128gb',
    description:
      'Samsung Galaxy Tab S10 Lite 6GB/128GB: màn hình TFT 10.9 inch 2112 x 1320 tần số quét 90Hz, chip Exynos 1380, camera sau 8MP, camera trước 5MP, pin 8000 mAh, loa kép, kèm bút S Pen.',
    ram_gb: 6,
    storage_gb: 128,
    screen_size_inch: 10.9,
    battery_mah: 8000,
    has_5g: null,
    colors: ['Xám', 'Bạc', 'Đỏ San Hô'],
    images: [],
    key_specs: {
      screen: '10.9" TFT WUXGA+ 2112 x 1320, 90Hz',
      chip: 'Exynos 1380',
      ram: '6GB',
      storage: '128GB',
      camera: '8MP sau; 5MP trước',
      battery: '8000 mAh',
    },
    specifications: {
      availability: {
        announced: '2025, August 25',
        status: 'Available from 2025, September 5 in select markets',
      },
      design: {
        dimensions: '254.3 x 165.8 x 6.6 mm',
        weight_g: 524,
        colors: ['Xám', 'Bạc', 'Đỏ San Hô'],
      },
      display: {
        size_inch: 10.9,
        type: 'TFT, 16M colors, 90Hz',
        resolution: '2112 x 1320 pixels (WUXGA+)',
        refresh_rate_hz: 90,
        features: 'S Pen supported, S Pen in box',
      },
      hardware: {
        chipset: 'Exynos 1380',
        cpu: 'Octa-core (2.4GHz, 2GHz)',
        ram_gb: 6,
        storage_gb: 128,
        storage_expansion: SAMSUNG_STORAGE_EXPANSION,
        os: 'Android 15.0',
      },
      battery: {
        capacity_mah: 8000,
        type: '8000 mAh (typical), non-removable; video playback up to 16 h',
        charging: 'Super Fast Charging',
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '8 MP, autofocus',
        video_recording: 'FHD (1920 x 1080) @30fps',
        front_camera: '5 MP',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: WLAN_AX,
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, gyro, geomagnetic, Hall, light',
        location: LOCATION,
        nfc: false,
      },
      cellular: {},
      regulatory: {
        certifications: 'Samsung Vietnam page SKU SM-X400NZAAXXV (Wi-Fi)',
      },
      multimedia: {
        loudspeaker: '2 speakers (1.6W)',
      },
    },
    sources: {
      availability: NEWS_S10L,
      design: VN_S10L_WIFI,
      'design.weight_g': SMP_S10L,
      display: VN_S10L_WIFI,
      hardware: VN_S10L_WIFI,
      'hardware.chipset': SMP_S10L,
      'hardware.os': SMP_S10L,
      battery: VN_S10L_WIFI,
      camera: VN_S10L_WIFI,
      connectivity: VN_S10L_WIFI,
      cellular: VN_S10L_WIFI,
      regulatory: VN_S10L_WIFI,
      multimedia: SMP_S10L,
    },
    aliases: [
      'Samsung Galaxy Tab S10 Lite Wifi 6GB/128GB',
      'Samsung Galaxy Tab S10 Lite 5G 6GB/128GB',
      'Máy tính bảng Samsung Galaxy Tab S10 Lite 128GB',
    ],
  },

  // ---------------------------------------------------------------------------------------
  // 6. Samsung Galaxy Tab S11 12GB/128GB
  // ---------------------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Samsung',
    model: 'Galaxy Tab S11',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-tab-s11:128gb',
    name: 'Samsung Galaxy Tab S11 128GB',
    slug: 'samsung-galaxy-tab-s11-128gb',
    description:
      'Samsung Galaxy Tab S11 12GB/128GB: màn hình Dynamic AMOLED 2X 11 inch 2560 x 1600 tần số quét 120Hz, chip MediaTek Dimensity 9400+, camera sau 13MP, pin 8400 mAh sạc 45W, kháng nước bụi IP68, kèm bút S Pen.',
    ram_gb: 12,
    storage_gb: 128,
    screen_size_inch: 11,
    battery_mah: 8400,
    has_5g: null,
    colors: ['Xám', 'Bạc'],
    images: [],
    key_specs: {
      screen: '11" Dynamic AMOLED 2X WQXGA 2560 x 1600, 120Hz, 1600 nits',
      chip: 'MediaTek Dimensity 9400+',
      ram: '12GB',
      storage: '128GB',
      camera: '13MP sau; 12MP trước',
      battery: '8400 mAh, sạc 45W',
    },
    specifications: {
      availability: {
        announced: '2025, September 4',
        status: 'Available from 2025, September 4 in select markets',
      },
      design: {
        dimensions: '253.8 x 165.3 x 5.5 mm',
        materials: 'Armor Aluminum',
        resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
        biometrics: 'Fingerprint (on display)',
        colors: ['Xám', 'Bạc'],
      },
      display: {
        size_inch: 11,
        type: 'Dynamic AMOLED 2X, 16M colors, 120Hz, peak 1600 nits, 1000 nits (HBM)',
        resolution: '2560 x 1600 pixels (WQXGA)',
        refresh_rate_hz: 120,
        features: 'S Pen supported, S Pen in box',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 9400+',
        cpu: 'Octa-core (3.73GHz, 3.3GHz, 2.4GHz)',
        ram_gb: 12,
        storage_gb: 128,
        storage_expansion: SAMSUNG_STORAGE_EXPANSION,
        os: 'Android 16, One UI 8',
      },
      battery: {
        capacity_mah: 8400,
        type: '8400 mAh (typical), non-removable; video playback up to 18 h',
        charging: '45W wired',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '13 MP, autofocus',
        flash: 'Yes',
        video_recording: 'UHD 4K (3840 x 2160) @30fps',
        front_camera: '12 MP ultra-wide',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: WLAN_6E,
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, Hall, light',
        location: LOCATION,
        nfc: false,
      },
      cellular: {},
      regulatory: {
        certifications: 'Samsung Vietnam page SKU SM-X730NZAAXXV (Wi-Fi)',
      },
      multimedia: {
        loudspeaker: 'Quad speakers',
      },
    },
    sources: {
      availability: NEWS_S11,
      design: VN_S11_WIFI,
      'design.dimensions': NEWS_S11,
      display: VN_S11_WIFI,
      hardware: VN_S11_WIFI,
      'hardware.chipset': NEWS_S11,
      'hardware.os': NEWS_S11,
      battery: VN_S11_WIFI,
      'battery.charging': NEWS_S11,
      'battery.fast_charging_w': NEWS_S11,
      camera: VN_S11_WIFI,
      connectivity: VN_S11_WIFI,
      cellular: VN_S11_WIFI,
      regulatory: VN_S11_WIFI,
      multimedia: NEWS_S11,
    },
    aliases: [
      'Samsung Galaxy Tab S11 5G 12GB/128GB',
      'Máy tính bảng Samsung Galaxy Tab S11 5G 128GB',
      'Samsung Galaxy Tab S11 128GB',
    ],
  },

  // ---------------------------------------------------------------------------------------
  // 7. Xiaomi Redmi Pad 2 Pro 6GB/128GB
  // ---------------------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Xiaomi',
    model: 'Redmi Pad 2 Pro',
    variant_name: '128GB',
    model_key: 'xiaomi:redmi-pad-2-pro:128gb',
    name: 'Xiaomi Redmi Pad 2 Pro 128GB',
    slug: 'xiaomi-redmi-pad-2-pro-128gb',
    description:
      'Xiaomi Redmi Pad 2 Pro 6GB/128GB: màn hình 12.1 inch 2.5K (2560 x 1600) tần số quét tối đa 120Hz, chip Snapdragon 7s Gen 4, pin 12000 mAh sạc nhanh 33W, camera trước 8MP, bốn loa.',
    ram_gb: 6,
    storage_gb: 128,
    screen_size_inch: 12.1,
    battery_mah: 12000,
    has_5g: null,
    colors: ['Tím oải hương', 'Bạc', 'Xám Graphite'],
    images: [],
    key_specs: {
      screen: '12.1" 2.5K 2560 x 1600, tối đa 120Hz, 600 nits (HBM)',
      chip: 'Snapdragon 7s Gen 4 (4 nm)',
      ram: '6GB',
      storage: '128GB',
      camera: '8MP (Wi-Fi) hoặc 13MP (5G) sau; 8MP trước',
      battery: '12000 mAh (typ), sạc nhanh 33W',
    },
    specifications: {
      availability: {
        announced: '2025, September 24',
      },
      design: {
        dimensions: '279.8 x 181.65 x 7.5 mm',
        colors: ['Tím oải hương', 'Bạc', 'Xám Graphite'],
      },
      display: {
        size_inch: 12.1,
        type: '2.5K, 16:10, up to 120Hz, 500 nits (typ), 600 nits (HBM), 1.07 billion colors, Dolby Vision',
        resolution: '2560 x 1600 pixels (249 ppi)',
        refresh_rate_hz: 120,
        ppi: 249,
        features:
          'Touch sampling rate up to 360Hz (240Hz with pen); reading mode; wet touch technology',
      },
      hardware: {
        chipset: 'Snapdragon 7s Gen 4 (4 nm)',
        cpu: '1x A720 2.7GHz + 3x A720 2.4GHz + 4x A520 1.8GHz',
        gpu: 'Adreno 810 @1150MHz',
        ram_gb: 6,
        storage_gb: 128,
        storage_expansion: 'Up to 2TB',
        os: 'Xiaomi HyperOS 2',
      },
      battery: {
        capacity_mah: 12000,
        type: '12000 mAh (typ)',
        charging: '33W fast charging, USB Type-C; no charger in the box',
        fast_charging_w: 33,
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera:
          '8 MP, f/2, 1/4", 1.12µm (Wi-Fi model); 13 MP, f/2.2, 1/3.06", 1.12µm (5G model)',
        video_recording: '1080p at 30 fps (Wi-Fi model); 1080p at 60 fps (5G model)',
        front_camera: '8 MP, f/2.28, 1/4", 1.12µm; video 1080p@30fps, 720p@30fps',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 6',
        usb: 'USB Type-C, USB 2.0',
        sensors:
          'Accelerometer, gyroscope, ambient light, color temperature, electronic compass, Hall',
      },
      cellular: {},
      regulatory: {
        certifications:
          'TÜV Rheinland: Low Blue Light (Hardware Solution), Flicker Free, Circadian Friendly (display, per mi.com/vn)',
      },
      multimedia: {
        loudspeaker: 'Quad speakers',
        audio_features: 'SBC, AAC, LDAC',
      },
    },
    sources: {
      availability: NBC_PAD2PRO_LAUNCH,
      design: MI_VN_PAD2PRO,
      display: MI_VN_PAD2PRO,
      hardware: MI_VN_PAD2PRO,
      battery: MI_VN_PAD2PRO,
      camera: MI_VN_PAD2PRO,
      'camera.main_camera': MI_VN_PAD2PRO_5G,
      'camera.video_recording': MI_VN_PAD2PRO_5G,
      connectivity: MI_VN_PAD2PRO,
      cellular: MI_VN_PAD2PRO,
      regulatory: MI_VN_PAD2PRO,
      multimedia: NBC_PAD2PRO_LAUNCH,
      'multimedia.audio_features': MI_VN_PAD2PRO,
    },
    aliases: [
      'Máy tính bảng Redmi Pad 2 Pro 5G 6GB/128GB',
      'Xiaomi Redmi Pad 2 Pro WiFi 6GB/128GB',
      'Xiaomi Redmi Pad 2 Pro 128GB',
    ],
  },

  // ---------------------------------------------------------------------------------------
  // 8. Samsung Galaxy Tab S12 Plus 12GB/256GB
  // ---------------------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Samsung',
    model: 'Galaxy Tab S12 Plus',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-tab-s12-plus:256gb',
    name: 'Samsung Galaxy Tab S12 Plus 256GB',
    slug: 'samsung-galaxy-tab-s12-plus-256gb',
    description:
      'Samsung Galaxy Tab S12 Plus 12GB/256GB: màn hình Dynamic AMOLED 2X 12.6 inch 2800 x 1752 tần số quét 120Hz, chip MediaTek Dimensity 9500, camera sau 13MP, pin 10600 mAh sạc 45W, kháng nước bụi IP68, kèm bút S Pen.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 12.6,
    battery_mah: 10600,
    has_5g: null,
    colors: ['Xám', 'Bạc'],
    images: [],
    key_specs: {
      screen: '12.6" Dynamic AMOLED 2X WQXGA+ 2800 x 1752, 120Hz, 1600 nits',
      chip: 'MediaTek Dimensity 9500 (3 nm)',
      ram: '12GB',
      storage: '256GB',
      camera: '13MP sau; 12MP trước',
      battery: '10600 mAh, sạc 45W',
    },
    specifications: {
      availability: {
        announced: '2026, September 30',
        status: 'Available from 2026, October 7 in select markets',
      },
      design: {
        dimensions: '289.5 x 187.8 x 5.3 mm',
        materials: 'Armor Aluminum',
        resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
        biometrics: 'Fingerprint (on display)',
        colors: ['Xám', 'Bạc'],
      },
      display: {
        size_inch: 12.6,
        type: 'Dynamic AMOLED 2X, 16M colors, 120Hz, peak 1600 nits, 1000 nits (HBM)',
        resolution: '2800 x 1752 pixels (WQXGA+)',
        refresh_rate_hz: 120,
        features: 'S Pen supported, S Pen in box',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 9500 (3 nm)',
        cpu: 'Octa-core (4.21GHz, 3.5GHz, 2.7GHz)',
        ram_gb: 12,
        storage_gb: 256,
        storage_expansion: SAMSUNG_STORAGE_EXPANSION,
        os: 'Android 17, One UI 9',
      },
      battery: {
        capacity_mah: 10600,
        type: '10600 mAh (typical), non-removable; video playback up to 21 h',
        charging: 'Super Fast Charging 2.0, up to 45W wired',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '13 MP, autofocus',
        flash: 'Yes',
        video_recording: 'UHD 4K (3840 x 2160) @60fps',
        front_camera: '12 MP ultra-wide',
      },
      connectivity: {
        bluetooth: '6.0',
        wlan: WLAN_6E,
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, Hall, light',
        location: LOCATION,
        nfc: false,
      },
      cellular: {},
      regulatory: {
        certifications: 'Samsung Vietnam page SKU SM-X846BZAAXXV (5G)',
      },
      multimedia: {
        loudspeaker: 'Quad speakers (4-channel spatial audio)',
      },
    },
    sources: {
      availability: NEWS_S12,
      design: VN_S12P_5G,
      'design.dimensions': NEWS_S12,
      display: VN_S12P_5G,
      hardware: VN_S12P_5G,
      'hardware.os': NEWS_S12,
      battery: VN_S12P_5G,
      camera: VN_S12P_5G,
      'camera.front_camera': NEWS_S12,
      connectivity: VN_S12P_5G,
      cellular: VN_S12P_5G,
      regulatory: VN_S12P_5G,
      multimedia: NEWS_S12,
    },
    aliases: [
      'Samsung Galaxy Tab S12 Plus 5G 12GB/256GB',
      'Samsung Galaxy Tab S12 Plus Wifi 12GB/256GB',
      'Máy tính bảng Samsung Galaxy Tab S12 Plus 256GB',
    ],
  },
];

export const SOURCED_SEEDS_WAVE2_TABLETS: FlagshipDeviceSeed[] = [
  ipadA16(512),
  ipadAir(13, 256),
  ipadAir(13, 512),
  ipadAir(11, 1024),
  ipadPro(11, 512),
  ipadPro(11, 1024),
  ipadPro(11, 2048),
  ipadPro(13, 512),
  ...NON_APPLE_TABLET_SEEDS,
];

export const SOURCED_SEEDS_WAVE2_LAPTOPS: FlagshipDeviceSeed[] = [
  macbookPro(16, M5_PRO_16, 1024),
  macbookPro(14, M5_PRO_14, 1024),
  macbookPro(16, M5_MAX, 2048),
  macbookPro(14, M5_MAX, 2048),
];

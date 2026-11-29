import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * Wave 1 sourced seeds, part 2 (DOS/Rate#1994): the Apple tablets and laptops that the
 * Rate Services census (2026-11-28) found on 3 or more chains with no master, and that
 * Apple publishes a complete specification page for. Spec-only, like every seed: no
 * listing, price, merchant or review. Every spec group is cited in `sources` (a whole
 * group, or a field path where one page is narrower, -> URL). Manufacturer pages only:
 * Apple's technical specifications, its support spec archive for models Apple no longer
 * sells, and the Apple Newsroom release for dates.
 *
 * What the seeds leave out, on purpose (JOY, 2026-11-29, #1858: only sourced values stay):
 * - Values no Apple page states: RAM where Apple does not publish it (iPad A16, iPad mini),
 *   battery capacity in mAh (Apple states watt-hours only), process node, refresh rate of
 *   the LCD iPads, retail prices.
 * - Template fields: no certification code lists, no Bluetooth profile lists, no cellular
 *   fields on the tablets (the model_key does not split Wi-Fi from Wi-Fi + Cellular, so the
 *   tablets' `cellular` group is empty: it only satisfies the spec audit, which requires the
 *   group, and states no value that is wrong for the cellular listings), and no rear camera
 *   on the laptops. The `has_5g` column of a dual-variant (Wi-Fi + Cellular) tablet seed is
 *   `null` (unknown at the master level) rather than `false`, while laptops stay `false`.
 * - Colours are Apple's English finish names; no `images` (Rate holds no licensed picture).
 *
 * A model_key can cover more than one Apple configuration (MacBook Air 13 inch 512GB also
 * comes with the 10-core GPU, the 1TB Airs with 24GB, the 14 inch M5 Pro line with 24GB or
 * 32GB). Each seed states Apple's base configuration for its storage, as the listing titles
 * in the census do (16GB, 8-core GPU on the 13 inch 512GB Air).
 *
 * Several seeds share one Apple page, so the storage-dependent facts are stated per
 * variant: the Apple page lists chip cores or RAM per storage where they differ, and each
 * seed carries the row for its own storage.
 */

type Specs = FlagshipDeviceSeed['specifications'];
type Group<K extends keyof Specs> = NonNullable<Specs[K]>;

const IPAD_AIR_SPECS = 'https://www.apple.com/ipad-air/specs/';
const IPAD_AIR_NEWS =
  'https://www.apple.com/newsroom/2026/03/apple-introduces-the-new-ipad-air-powered-by-m4/';
const IPAD_A16_SPECS = 'https://www.apple.com/ipad-11/specs/';
const IPAD_A16_SUPPORT = 'https://support.apple.com/en-us/122240';
const IPAD_MINI8_SPECS = 'https://www.apple.com/ipad-mini/specs/';
const IPAD_MINI8_NEWS =
  'https://www.apple.com/newsroom/2026/10/apple-gives-ipad-mini-its-biggest-update-ever/';
const IPAD_MINI7_SUPPORT = 'https://support.apple.com/en-us/121456';
export const IPAD_PRO_SPECS = 'https://www.apple.com/ipad-pro/specs/';
export const IPAD_PRO_NEWS =
  'https://www.apple.com/newsroom/2025/10/apple-introduces-the-powerful-new-ipad-pro-with-the-m5-chip/';
const MBA_SPECS = 'https://www.apple.com/macbook-air/specs/';
const MBA_NEWS =
  'https://www.apple.com/newsroom/2026/03/apple-introduces-the-new-macbook-air-with-m5/';
const NEO_SPECS = 'https://www.apple.com/macbook-neo/specs/';
const NEO_NEWS = 'https://www.apple.com/newsroom/2026/03/say-hello-to-macbook-neo/';
const MBP_M5_SUPPORT = 'https://support.apple.com/en-us/125405';
const MBP_M5_NEWS =
  'https://www.apple.com/newsroom/2025/10/apple-unveils-new-14-inch-macbook-pro-powered-by-the-m5-chip/';
export const MBP_SPECS = 'https://www.apple.com/macbook-pro/specs/';
const MBP_M6_NEWS =
  'https://www.apple.com/newsroom/2026/10/apple-introduces-the-new-14-inch-macbook-pro-with-m6/';

export const ENERGY_STAR = 'ENERGY STAR certified';
/** The iPad pages differ on 720p: the A16 page says 30 or 60 fps, every other page 30 fps. */
const ipadVideo = (fps720: string): string =>
  `4K video recording at 24, 25, 30 or 60 fps; 1080p HD at 25, 30 or 60 fps; 720p HD at ${fps720} fps`;
export const IPAD_VIDEO_4K_60 = ipadVideo('30');
export const IPAD_LOCATION = 'Digital compass, Wi-Fi, iBeacon microlocation';
export const IPAD_SENSORS_TOUCH_ID =
  'Touch ID, three-axis gyro, accelerometer, barometer, ambient light sensor';

/** The hardware source also covers the one-line cellular and regulatory groups. */
function groupSource(sources: Record<string, string>, group: string): string {
  const url = sources[group];
  if (!url) throw new Error(`seed has no ${group} source`);
  return url;
}

function storageLabel(storageGb: number): string {
  return storageGb >= 1024 ? `${storageGb / 1024}TB` : `${storageGb}GB`;
}

// ---------------------------------------------------------------------------------------
// Tablets
// ---------------------------------------------------------------------------------------

export interface TabletInput {
  readonly brandModelKey: string; // "apple:ipad-air-m4-11"
  readonly model: string;
  readonly slugBase: string;
  readonly storageGb: number;
  readonly ramGb?: number;
  readonly screenInch: number;
  readonly colors: string[];
  readonly description: string;
  readonly keySpecs: { screen: string; chip: string; camera: string; battery: string };
  readonly specs: Omit<Specs, 'design' | 'hardware' | 'cellular' | 'regulatory'> & {
    design: Group<'design'>;
    hardware: Group<'hardware'>;
  };
  readonly sources: Record<string, string>;
  readonly aliases: readonly string[];
}

export function tablet(input: TabletInput): FlagshipDeviceSeed {
  const storage = storageLabel(input.storageGb);
  const hardware = {
    ...input.specs.hardware,
    ...(input.ramGb === undefined ? {} : { ram_gb: input.ramGb }),
    storage_gb: input.storageGb,
  };
  return {
    categorySlug: 'tablets',
    brand: 'Apple',
    model: input.model,
    variant_name: storage,
    model_key: `${input.brandModelKey}:${input.storageGb}gb`,
    name: `Apple ${input.model} ${storage}`,
    slug: `${input.slugBase}-${input.storageGb}gb`,
    description: input.description,
    ram_gb: input.ramGb ?? null,
    storage_gb: input.storageGb,
    screen_size_inch: input.screenInch,
    battery_mah: null,
    has_5g: null,
    colors: input.colors,
    images: [],
    key_specs: {
      ...input.keySpecs,
      storage,
      ...(input.ramGb === undefined ? {} : { ram: `${input.ramGb}GB` }),
    },
    specifications: {
      ...input.specs,
      design: { ...input.specs.design, colors: input.colors },
      hardware,
      // Empty on purpose: the spec audit requires the group, but the key covers Wi-Fi and
      // Wi-Fi + Cellular models, so no cellular value is true for both.
      cellular: {},
      regulatory: { certifications: ENERGY_STAR },
    },
    sources: {
      ...input.sources,
      cellular: groupSource(input.sources, 'hardware'),
      regulatory: groupSource(input.sources, 'hardware'),
    },
    aliases: input.aliases,
  };
}

export function ipadAir(size: 11 | 13, storageGb: 128 | 256 | 512 | 1024): FlagshipDeviceSeed {
  const big = size === 13;
  const storage = storageLabel(storageGb);
  return tablet({
    brandModelKey: `apple:ipad-air-m4-${size}`,
    model: `iPad Air M4 ${size} inch`,
    slugBase: `apple-ipad-air-m4-${size}-inch`,
    storageGb,
    ramGb: 12,
    screenInch: size,
    colors: ['Blue', 'Purple', 'Starlight', 'Space Gray'],
    description: `Apple iPad Air ${size} inch (M4): Liquid Retina ${big ? '12.9" (2732 x 2048)' : '10.86" (2360 x 1640)'} display, chip Apple M4 (8-core CPU, 9-core GPU) with 12GB unified memory, camera sau 12MP, Wi-Fi 7, Bluetooth 6, ${storage}.`,
    keySpecs: {
      screen: big
        ? '13" Liquid Retina IPS, 2732 x 2048, 264 ppi, 600 nits'
        : '11" Liquid Retina IPS, 2360 x 1640, 264 ppi, 500 nits',
      chip: 'Apple M4, 8-core CPU, 9-core GPU',
      camera: '12MP Wide sau; 12MP Center Stage trước',
      battery: big
        ? '36.59 Wh, lên đến 10 giờ xem video hoặc lướt web Wi-Fi'
        : '28.93 Wh, lên đến 10 giờ xem video hoặc lướt web Wi-Fi',
    },
    specs: {
      availability: {
        announced: '2026, March 2',
        status: 'Available from 2026, March 11 (pre-orders from 2026, March 4)',
      },
      design: big
        ? {
            dimensions: '280.6 x 214.9 x 6.1 mm',
            weight_g: 616,
            biometrics: 'Touch ID (top button)',
            keys: 'Top button with Touch ID, volume buttons, Smart Connector, magnetic connector',
          }
        : {
            dimensions: '247.6 x 178.5 x 6.1 mm',
            weight_g: 464,
            biometrics: 'Touch ID (top button)',
            keys: 'Top button with Touch ID, volume buttons, Smart Connector, magnetic connector',
          },
      display: big
        ? {
            size_inch: 13,
            type: 'Liquid Retina, LED-backlit Multi-Touch display with IPS technology, 600 nits',
            resolution: '2732 x 2048 pixels (264 ppi)',
            ppi: 264,
            features:
              'Wide color (P3), True Tone, fully laminated, antireflective coating, fingerprint-resistant oleophobic coating; 12.9" measured diagonally as a rectangle; supports Apple Pencil Pro, Apple Pencil (USB-C) and Apple Pencil hover',
          }
        : {
            size_inch: 11,
            type: 'Liquid Retina, LED-backlit Multi-Touch display with IPS technology, 500 nits',
            resolution: '2360 x 1640 pixels (264 ppi)',
            ppi: 264,
            features:
              'Wide color (P3), True Tone, fully laminated, antireflective coating, fingerprint-resistant oleophobic coating; 10.86" measured diagonally as a rectangle; supports Apple Pencil Pro, Apple Pencil (USB-C) and Apple Pencil hover',
          },
      hardware: {
        chipset: 'Apple M4',
        cpu: '8-core CPU (3 performance + 5 efficiency cores); 16-core Neural Engine',
        gpu: '9-core GPU with hardware-accelerated ray tracing; 120GB/s memory bandwidth',
        os: 'iPadOS',
      },
      battery: {
        type: `Built-in ${big ? '36.59' : '28.93'} Wh rechargeable lithium-polymer battery`,
        charging:
          'USB-C; 20W USB-C power adapter in the box; up to 10 hours of web surfing on Wi-Fi or video',
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '12 MP Wide, f/1.8, five-element lens, autofocus with Focus Pixels',
        video_recording: `${IPAD_VIDEO_4K_60}; slo-mo 1080p at 120 or 240 fps`,
        front_camera:
          '12 MP Center Stage (landscape), f/2.0, 1080p HD video at 25, 30 or 60 fps, Retina Flash',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be) with 2x2 MIMO, simultaneous dual band',
        usb: 'USB-C, USB 3 (up to 10Gb/s), DisplayPort',
        sensors: IPAD_SENSORS_TOUCH_ID,
        location: IPAD_LOCATION,
        other: 'Apple N1 wireless networking chip; Thread networking technology',
      },
      multimedia: { loudspeaker: 'Landscape stereo speakers' },
    },
    sources: {
      availability: IPAD_AIR_NEWS,
      design: IPAD_AIR_SPECS,
      display: IPAD_AIR_SPECS,
      hardware: IPAD_AIR_SPECS,
      battery: IPAD_AIR_SPECS,
      camera: IPAD_AIR_SPECS,
      connectivity: IPAD_AIR_SPECS,
      multimedia: IPAD_AIR_SPECS,
    },
    aliases: [
      `Apple iPad Air M4 ${size} inch Wi-Fi ${storage}`,
      `iPad Air ${size} inch M4 ${storage}`,
      `Máy tính bảng iPad Air M4 ${size} inch ${storage}`,
    ],
  });
}

export function ipadA16(storageGb: 128 | 256 | 512): FlagshipDeviceSeed {
  const storage = storageLabel(storageGb);
  return tablet({
    brandModelKey: 'apple:ipad-a16',
    model: 'iPad A16',
    slugBase: 'apple-ipad-a16',
    storageGb,
    screenInch: 11,
    colors: ['Silver', 'Blue', 'Pink', 'Yellow'],
    description: `Apple iPad 11 inch (A16): Liquid Retina 10.86" (2360 x 1640) display, chip A16 (5-core CPU, 4-core GPU), camera sau 12MP, Wi-Fi 6, Bluetooth 5.3, ${storage}.`,
    keySpecs: {
      screen: '11" Liquid Retina IPS, 2360 x 1640, 264 ppi, 500 nits',
      chip: 'Apple A16, 5-core CPU, 4-core GPU',
      camera: '12MP Wide sau; 12MP Center Stage trước',
      battery: '28.93 Wh, lên đến 10 giờ xem video hoặc lướt web Wi-Fi',
    },
    specs: {
      availability: { announced: '2025' },
      design: {
        dimensions: '248.6 x 179.5 x 7 mm',
        weight_g: 477,
        biometrics: 'Touch ID (top button)',
        keys: 'Top button with Touch ID, volume buttons, Smart Connector',
      },
      display: {
        size_inch: 11,
        type: 'Liquid Retina, LED-backlit Multi-Touch display with IPS technology, 500 nits',
        resolution: '2360 x 1640 pixels (264 ppi)',
        ppi: 264,
        features:
          'True Tone, fingerprint-resistant oleophobic coating; 10.86" measured diagonally as a rectangle; supports Apple Pencil (USB-C) and Apple Pencil (1st generation) with the USB-C to Apple Pencil Adapter',
      },
      hardware: {
        chipset: 'Apple A16',
        cpu: '5-core CPU; 16-core Neural Engine',
        gpu: '4-core GPU',
        os: 'iPadOS',
      },
      battery: {
        type: 'Built-in 28.93 Wh rechargeable lithium-polymer battery',
        charging:
          'USB-C; 20W USB-C power adapter in the box; up to 10 hours of web surfing on Wi-Fi or video',
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '12 MP Wide, f/1.8, five-element lens',
        video_recording: `${ipadVideo('30 or 60')}; slo-mo 1080p at 120 or 240 fps`,
        front_camera:
          '12 MP Center Stage (landscape), f/2.4, 1080p HD video at 25, 30 or 60 fps, Retina Flash',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6 (802.11ax) with 2x2 MIMO, simultaneous dual band',
        usb: 'USB-C, USB 2.0 (up to 480Mb/s), DisplayPort',
        sensors: IPAD_SENSORS_TOUCH_ID,
        location: IPAD_LOCATION,
      },
      multimedia: { loudspeaker: 'Landscape stereo speakers' },
    },
    sources: {
      availability: IPAD_A16_SUPPORT,
      design: IPAD_A16_SPECS,
      display: IPAD_A16_SPECS,
      hardware: IPAD_A16_SPECS,
      battery: IPAD_A16_SPECS,
      camera: IPAD_A16_SPECS,
      connectivity: IPAD_A16_SPECS,
      multimedia: IPAD_A16_SPECS,
    },
    aliases: [
      `Apple iPad A16 Wi-Fi ${storage}`,
      `iPad A16 ${storage}`,
      `Máy tính bảng iPad A16 ${storage}`,
    ],
  });
}

function ipadMini8(storageGb: 128 | 256 | 512): FlagshipDeviceSeed {
  const storage = storageLabel(storageGb);
  const bigChip = storageGb === 512;
  return tablet({
    brandModelKey: 'apple:ipad-mini-8',
    model: 'iPad mini 8',
    slugBase: 'apple-ipad-mini-8',
    storageGb,
    screenInch: 8.5,
    colors: ['Midnight', 'Starlight'],
    description: `Apple iPad mini 8: Super Retina XDR OLED 8.5" (2316 x 1512) display, chip A20 Pro (${bigChip ? '6' : '5'}-core CPU, 7-core GPU), IP67, camera sau 12MP, Wi-Fi 7, Bluetooth 6, ${storage}.`,
    keySpecs: {
      screen: '8.5" Super Retina XDR OLED, 2316 x 1512, 326 ppi, 1200 nits (HDR)',
      chip: `Apple A20 Pro, ${bigChip ? '6' : '5'}-core CPU, 7-core GPU`,
      camera: '12MP Wide sau; 12MP Center Stage trước',
      battery:
        '18.9 Wh, lên đến 10 giờ xem video hoặc lướt web Wi-Fi, sạc nhanh 50% trong khoảng 30 phút',
    },
    specs: {
      availability: {
        announced: '2026, October 26',
        status: 'Available from 2026, November 6 (pre-orders from 2026, October 28)',
      },
      design: {
        dimensions: '195.3 x 132.6 x 5.4 mm',
        weight_g: 255,
        resistance: 'IP67 (maximum depth of 1 meter up to 30 minutes, IEC 60529)',
        biometrics: 'Touch ID (top button)',
        keys: 'Top button with Touch ID, volume buttons, magnetic connector',
      },
      display: {
        size_inch: 8.5,
        type: `OLED, Super Retina XDR, SDR 600 nits max, XDR 600 nits full screen and 1200 nits peak (HDR content only)${storageGb >= 256 ? '; nano-texture display glass option' : ''}`,
        resolution: '2316 x 1512 pixels (326 ppi)',
        ppi: 326,
        features:
          'Wide color (P3), True Tone, 2,000,000:1 contrast ratio, fully laminated, antireflective coating, fingerprint-resistant oleophobic coating; supports Apple Pencil Pro, Apple Pencil (USB-C) and Apple Pencil hover',
      },
      hardware: {
        chipset: 'Apple A20 Pro',
        cpu: bigChip
          ? '6-core CPU (2 super cores + 4 efficiency cores); dual 16-core Neural Engine'
          : '5-core CPU (2 super cores + 3 efficiency cores); 16-core Neural Engine',
        gpu: '7-core GPU with Neural Accelerators and hardware-accelerated ray tracing',
        os: 'iPadOS',
      },
      battery: {
        type: 'Built-in 18.9 Wh rechargeable lithium-polymer battery',
        charging:
          'USB-C; 20W USB-C power adapter in the box; up to 50% in about 30 minutes with a 35W or higher USB-C adapter (sold separately); up to 10 hours of web surfing on Wi-Fi or video',
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '12 MP Wide, f/1.8, five-element lens, autofocus with Focus Pixels',
        flash: 'Adaptive True Tone flash',
        video_recording: `${IPAD_VIDEO_4K_60}; slo-mo 1080p at 120 or 240 fps`,
        front_camera:
          '12 MP Center Stage (landscape), f/2.0, 1080p HD video at 25, 30 or 60 fps, Retina Flash',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be) with 2x2 MIMO, simultaneous dual band',
        usb: 'USB-C, USB 3 (up to 10Gb/s), DisplayPort',
        sensors: IPAD_SENSORS_TOUCH_ID,
        location: IPAD_LOCATION,
        other: 'Apple N1 wireless networking chip; Thread networking technology',
      },
      multimedia: { loudspeaker: 'Stereo audio using Acoustic Display' },
    },
    sources: {
      availability: IPAD_MINI8_NEWS,
      design: IPAD_MINI8_SPECS,
      display: IPAD_MINI8_SPECS,
      hardware: IPAD_MINI8_SPECS,
      battery: IPAD_MINI8_SPECS,
      camera: IPAD_MINI8_SPECS,
      connectivity: IPAD_MINI8_SPECS,
      multimedia: IPAD_MINI8_SPECS,
    },
    aliases: [
      `Apple iPad mini 8 Wi-Fi ${storage}`,
      `iPad Mini 8 ${storage}`,
      `Máy tính bảng iPad mini 8 ${storage}`,
    ],
  });
}

function ipadMini7(storageGb: 128 | 256): FlagshipDeviceSeed {
  const storage = storageLabel(storageGb);
  return tablet({
    brandModelKey: 'apple:ipad-mini-7',
    model: 'iPad mini 7',
    slugBase: 'apple-ipad-mini-7',
    storageGb,
    screenInch: 8.3,
    colors: ['Blue', 'Purple', 'Starlight', 'Space Gray'],
    description: `Apple iPad mini 7 (A17 Pro): Liquid Retina 8.3" (2266 x 1488) display, chip A17 Pro (6-core CPU, 5-core GPU), camera sau 12MP, Wi-Fi 6E, Bluetooth 5.3, ${storage}.`,
    keySpecs: {
      screen: '8.3" Liquid Retina IPS, 2266 x 1488, 326 ppi, 500 nits',
      chip: 'Apple A17 Pro, 6-core CPU, 5-core GPU',
      camera: '12MP Wide sau; 12MP Center Stage trước',
      battery: '19.3 Wh, lên đến 10 giờ xem video hoặc lướt web Wi-Fi',
    },
    specs: {
      availability: { announced: '2024' },
      design: {
        dimensions: '195.4 x 134.8 x 6.3 mm',
        weight_g: 293,
        biometrics: 'Touch ID (top button)',
        keys: 'Top button with Touch ID, volume buttons, magnetic connector',
      },
      display: {
        size_inch: 8.3,
        type: 'Liquid Retina, LED-backlit Multi-Touch display with IPS technology, 500 nits',
        resolution: '2266 x 1488 pixels (326 ppi)',
        ppi: 326,
        features:
          'Wide color (P3), True Tone, fully laminated, antireflective coating, fingerprint-resistant oleophobic coating; supports Apple Pencil Pro, Apple Pencil (USB-C) and Apple Pencil hover',
      },
      hardware: {
        chipset: 'Apple A17 Pro',
        cpu: '6-core CPU (2 performance + 4 efficiency cores); 16-core Neural Engine',
        gpu: '5-core GPU',
        os: 'iPadOS',
      },
      battery: {
        type: 'Built-in 19.3 Wh rechargeable lithium-polymer battery',
        charging:
          'USB-C; 20W USB-C power adapter in the box; up to 10 hours of web surfing on Wi-Fi or video',
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '12 MP Wide, f/1.8, five-element lens',
        flash: 'True Tone flash',
        video_recording: `${IPAD_VIDEO_4K_60}; slo-mo 1080p at 120 or 240 fps`,
        front_camera:
          '12 MP Center Stage, f/2.4, 1080p HD video at 25, 30 or 60 fps, Retina Flash with True Tone',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6E (802.11ax) with 2x2 MIMO, simultaneous dual band',
        usb: 'USB-C, USB 3 (up to 10Gb/s), DisplayPort',
        sensors: IPAD_SENSORS_TOUCH_ID,
        location: IPAD_LOCATION,
      },
      multimedia: { loudspeaker: 'Landscape stereo speakers' },
    },
    sources: {
      availability: IPAD_MINI7_SUPPORT,
      design: IPAD_MINI7_SUPPORT,
      display: IPAD_MINI7_SUPPORT,
      hardware: IPAD_MINI7_SUPPORT,
      battery: IPAD_MINI7_SUPPORT,
      camera: IPAD_MINI7_SUPPORT,
      connectivity: IPAD_MINI7_SUPPORT,
      multimedia: IPAD_MINI7_SUPPORT,
    },
    aliases: [
      `Apple iPad mini 7 Wi-Fi ${storage}`,
      `iPad mini 7 8.3" ${storage}`,
      `Máy tính bảng iPad mini 7 ${storage}`,
    ],
  });
}

function ipadPro13(): FlagshipDeviceSeed {
  return tablet({
    brandModelKey: 'apple:ipad-pro-m5-13',
    model: 'iPad Pro M5 13 inch',
    slugBase: 'apple-ipad-pro-m5-13-inch',
    storageGb: 256,
    ramGb: 12,
    screenInch: 13,
    colors: ['Silver', 'Space Black'],
    description:
      'Apple iPad Pro 13 inch (M5): Ultra Retina XDR Tandem OLED (2752 x 2064, ProMotion 10-120Hz), chip Apple M5 (9-core CPU, 10-core GPU) với 12GB unified memory, Face ID, Wi-Fi 7, Bluetooth 6, 256GB.',
    keySpecs: {
      screen: '13" Ultra Retina XDR Tandem OLED, 2752 x 2064, 264 ppi, 1600 nits (HDR)',
      chip: 'Apple M5, 9-core CPU, 10-core GPU',
      camera: '12MP Wide sau; 12MP Center Stage trước',
      battery: '38.99 Wh, lên đến 10 giờ xem video hoặc lướt web Wi-Fi',
    },
    specs: {
      availability: {
        announced: '2025, October 15',
        status: 'Available from 2025, October 22',
      },
      design: {
        dimensions: '281.6 x 215.5 x 5.1 mm',
        weight_g: 579,
        biometrics: 'Face ID',
        keys: 'Top button, volume buttons, Smart Connector, magnetic connector',
      },
      display: {
        size_inch: 13,
        type: 'Ultra Retina XDR, Tandem OLED; SDR 1000 nits max, XDR 1000 nits full screen and 1600 nits peak (HDR content only)',
        resolution: '2752 x 2064 pixels (264 ppi)',
        refresh_rate_hz: 120,
        ppi: 264,
        features:
          'ProMotion adaptive refresh rate from 10Hz to 120Hz, wide color (P3), True Tone, 2,000,000:1 contrast ratio, fully laminated, antireflective coating, nano-texture display glass option on 1TB and 2TB models; supports Apple Pencil Pro, Apple Pencil (USB-C) and Apple Pencil hover',
      },
      hardware: {
        chipset: 'Apple M5',
        cpu: '9-core CPU (3 super + 6 efficiency cores) on 256GB and 512GB models; 16-core Neural Engine',
        gpu: '10-core GPU with Neural Accelerators and hardware-accelerated ray tracing; 153GB/s memory bandwidth',
        os: 'iPadOS',
      },
      battery: {
        type: 'Built-in 38.99 Wh rechargeable lithium-polymer battery',
        charging:
          'USB-C; 20W USB-C power adapter in the box; up to 50% in about 30 minutes with a 60W or higher USB-C adapter (sold separately); up to 10 hours of web surfing on Wi-Fi or video',
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '12 MP Wide, f/1.8, five-element lens, autofocus with Focus Pixels',
        flash: 'Adaptive True Tone flash',
        video_recording: `${IPAD_VIDEO_4K_60}; ProRes 1080p at 30 fps (256GB storage); slo-mo 1080p at 120 or 240 fps`,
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
      'Apple iPad Pro M5 13 inch Wi-Fi 256GB',
      'iPad Pro M5 13 inch 256GB',
      'Máy tính bảng iPad Pro M5 13 inch 256GB',
    ],
  });
}

// ---------------------------------------------------------------------------------------
// Laptops
// ---------------------------------------------------------------------------------------

export interface LaptopInput {
  readonly brandModelKey: string;
  readonly model: string;
  readonly slugBase: string;
  readonly storageGb: number;
  readonly ramGb: number;
  readonly screenInch: number;
  readonly colors: string[];
  readonly description: string;
  readonly keySpecs: { screen: string; chip: string; battery: string };
  readonly specs: Omit<Specs, 'design' | 'hardware' | 'camera' | 'cellular' | 'regulatory'> & {
    design: Group<'design'>;
    hardware: Group<'hardware'>;
    camera: Group<'camera'>;
  };
  readonly sources: Record<string, string>;
  readonly aliases: readonly string[];
}

export function laptop(input: LaptopInput): FlagshipDeviceSeed {
  const storage = storageLabel(input.storageGb);
  return {
    categorySlug: 'laptops',
    brand: 'Apple',
    model: input.model,
    variant_name: storage,
    model_key: `${input.brandModelKey}:${input.storageGb}gb`,
    name: `Apple ${input.model} ${storage}`,
    slug: `${input.slugBase}-${input.storageGb}gb`,
    description: input.description,
    ram_gb: input.ramGb,
    storage_gb: input.storageGb,
    screen_size_inch: input.screenInch,
    battery_mah: null,
    has_5g: false,
    colors: input.colors,
    images: [],
    key_specs: {
      ...input.keySpecs,
      camera: input.specs.camera.front_camera?.split(',')[0] ?? '',
      storage,
      ram: `${input.ramGb}GB`,
    },
    specifications: {
      ...input.specs,
      design: { ...input.specs.design, colors: input.colors },
      hardware: {
        ...input.specs.hardware,
        ram_gb: input.ramGb,
        storage_gb: input.storageGb,
      },
      cellular: { has_5g: false },
      regulatory: { certifications: ENERGY_STAR },
    },
    sources: {
      ...input.sources,
      cellular: groupSource(input.sources, 'hardware'),
      regulatory: groupSource(input.sources, 'hardware'),
    },
    aliases: input.aliases,
  };
}

/** 13- and 15-inch MacBook Air with M5; the page lists RAM, GPU and storage per model. */
function macbookAir(size: 13 | 15, storageGb: 512 | 1024): FlagshipDeviceSeed {
  const big = size === 15;
  const storage = storageLabel(storageGb);
  // 13-inch Model 1 (512GB) has the 8-core GPU; every other listed model has 10 cores.
  const gpuCores = !big && storageGb === 512 ? 8 : 10;
  return laptop({
    brandModelKey: `apple:macbook-air-m5-${size}`,
    model: `MacBook Air M5 ${size} inch`,
    slugBase: `apple-macbook-air-m5-${size}-inch`,
    storageGb,
    ramGb: 16,
    screenInch: big ? 15.3 : 13.6,
    colors: ['Sky Blue', 'Silver', 'Starlight', 'Midnight'],
    description: `Apple MacBook Air ${big ? '15.3' : '13.6'} inch chip M5 (10-core CPU, ${gpuCores}-core GPU), 16GB unified memory, ${storage} SSD, Liquid Retina, Wi-Fi 7, Bluetooth 6, lên đến 18 giờ xem video.`,
    keySpecs: {
      screen: big
        ? '15.3" Liquid Retina IPS (2880 x 1864, 224 ppi, 500 nits)'
        : '13.6" Liquid Retina IPS (2560 x 1664, 224 ppi, 500 nits)',
      chip: `Apple M5 (10-core CPU / ${gpuCores}-core GPU)`,
      battery: `${big ? '66.5' : '53.8'} Wh (lên đến 18 giờ xem video, 15 giờ lướt web)`,
    },
    specs: {
      availability: {
        announced: '2026, March 3',
        status: 'Available from 2026, March 11 (pre-orders from 2026, March 4)',
      },
      design: {
        dimensions: big ? '340.4 x 237.6 x 11.5 mm' : '304.1 x 215.0 x 11.3 mm',
        weight_g: big ? 1510 : 1230,
        biometrics: 'Touch ID',
        keys: 'Backlit Magic Keyboard (78 ANSI or 79 ISO keys, 12 full-height function keys) with Touch ID; Force Touch trackpad',
      },
      display: {
        size_inch: big ? 15.3 : 13.6,
        type: 'Liquid Retina, LED-backlit display with IPS technology, 500 nits',
        resolution: big
          ? '2880 x 1864 native resolution at 224 pixels per inch'
          : '2560 x 1664 native resolution at 224 pixels per inch',
        ppi: 224,
        features: 'Support for 1 billion colors, wide color (P3), True Tone',
      },
      hardware: {
        chipset: 'Apple M5',
        cpu: '10-core CPU (4 super cores + 6 efficiency cores); 16-core Neural Engine',
        gpu: `${gpuCores}-core GPU with Neural Accelerators and hardware-accelerated ray tracing; 153GB/s memory bandwidth`,
        os: 'macOS',
      },
      battery: {
        type: `Built-in ${big ? '66.5' : '53.8'} Wh lithium-polymer battery`,
        charging:
          '40W Dynamic Power Adapter with 60W Max and USB-C to MagSafe 3 cable in the box; fast-charge capable with a 70W or higher USB PD power source; up to 18 hours video streaming, up to 15 hours wireless web',
      },
      camera: {
        front_camera: '12MP Center Stage camera with support for Desk View',
        video_recording: '1080p HD video recording',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be)',
        usb: 'Two Thunderbolt 4 (USB-C) ports (up to 40Gb/s, USB 4, DisplayPort), MagSafe 3 charging port',
        sensors: 'Touch ID, ambient light sensor',
        other: 'Apple N1 wireless networking chip; Thread networking technology',
      },
      multimedia: {
        loudspeaker: big
          ? 'Six-speaker sound system with force-cancelling woofers'
          : 'Four-speaker sound system',
        headphone_jack_35mm: true,
        audio_features:
          'Spatial Audio with Dolby Atmos on built-in speakers; three-mic array with directional beamforming; 3.5 mm headphone jack with high-impedance support',
      },
    },
    sources: {
      availability: MBA_NEWS,
      design: MBA_SPECS,
      display: MBA_SPECS,
      hardware: MBA_SPECS,
      battery: MBA_SPECS,
      camera: MBA_SPECS,
      connectivity: MBA_SPECS,
      multimedia: MBA_SPECS,
    },
    aliases: [
      `Apple MacBook Air M5 ${size} inch 10CPU ${gpuCores}GPU 16GB/${storage}`,
      `MacBook Air M5 ${size} inch ${storage}`,
      `Laptop Apple MacBook Air M5 ${size} inch ${storage}`,
    ],
  });
}

function macbookNeo(storageGb: 256 | 512): FlagshipDeviceSeed {
  const storage = storageLabel(storageGb);
  const touchId = storageGb === 512;
  return laptop({
    brandModelKey: 'apple:macbook-neo',
    model: 'MacBook Neo',
    slugBase: 'apple-macbook-neo',
    storageGb,
    ramGb: 8,
    screenInch: 13,
    colors: ['Silver', 'Blush', 'Citrus', 'Indigo'],
    description: `Apple MacBook Neo 13.0 inch chip A18 Pro (6-core CPU, 5-core GPU), 8GB unified memory, ${storage} SSD, Liquid Retina, Wi-Fi 6E, Bluetooth 6, lên đến 16 giờ xem video.`,
    keySpecs: {
      screen: '13.0" Liquid Retina IPS (2408 x 1506, 219 ppi, 500 nits)',
      chip: 'Apple A18 Pro (6-core CPU / 5-core GPU)',
      battery: '36.5 Wh (lên đến 16 giờ xem video, 11 giờ lướt web)',
    },
    specs: {
      availability: {
        announced: '2026, March 4',
        status: 'Available from 2026, March 11',
      },
      design: {
        dimensions: '297.5 x 206.4 x 12.7 mm',
        weight_g: 1230,
        ...(touchId ? { biometrics: 'Touch ID' } : {}),
        keys: touchId
          ? 'Magic Keyboard with Touch ID (78 ANSI or 79 ISO keys, 12 full-height function keys); Multi-Touch trackpad'
          : 'Magic Keyboard (78 ANSI or 79 ISO keys, 12 full-height function keys), no Touch ID; Multi-Touch trackpad',
      },
      display: {
        size_inch: 13,
        type: 'Liquid Retina, LED-backlit display with IPS technology, 500 nits',
        resolution: '2408 x 1506 native resolution at 219 pixels per inch',
        ppi: 219,
        features: 'Support for 1 billion colors, sRGB color',
      },
      hardware: {
        chipset: 'Apple A18 Pro',
        cpu: '6-core CPU (2 performance cores + 4 efficiency cores); 16-core Neural Engine',
        gpu: '5-core GPU; 60GB/s memory bandwidth',
        os: 'macOS',
      },
      battery: {
        type: 'Built-in 36.5 Wh lithium-ion battery',
        charging:
          '20W USB-C Power Adapter and USB-C charge cable (1.5 m) in the box; up to 16 hours video streaming, up to 11 hours wireless web',
      },
      camera: {
        front_camera: '1080p FaceTime HD camera',
        video_recording: '1080p HD video recording',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 6E (802.11ax)',
        usb: 'One USB 3 (USB-C) port (up to 10Gb/s, DisplayPort, charging) and one USB 2 (USB-C) port (up to 480Mb/s, charging)',
        ...(touchId ? { sensors: 'Touch ID' } : {}),
      },
      multimedia: {
        loudspeaker: 'Dual-speaker sound system',
        headphone_jack_35mm: true,
        audio_features:
          'Spatial Audio with Dolby Atmos on built-in speakers; dual-mic array with directional beamforming',
      },
    },
    sources: {
      availability: NEO_NEWS,
      design: NEO_SPECS,
      display: NEO_SPECS,
      hardware: NEO_SPECS,
      battery: NEO_SPECS,
      camera: NEO_SPECS,
      connectivity: NEO_SPECS,
      multimedia: NEO_SPECS,
    },
    aliases: [
      `Apple MacBook Neo 2026 8GB/${storage}`,
      `MacBook Neo ${storage}`,
      `Laptop Apple MacBook Neo ${storage}`,
    ],
  });
}

function macbookPro14M5(storageGb: 512 | 1024): FlagshipDeviceSeed {
  const storage = storageLabel(storageGb);
  return laptop({
    brandModelKey: 'apple:macbook-pro-m5-14',
    model: 'MacBook Pro M5 14 inch',
    slugBase: 'apple-macbook-pro-m5-14-inch',
    storageGb,
    ramGb: 16,
    screenInch: 14.2,
    colors: ['Space Black', 'Silver'],
    description: `Apple MacBook Pro 14.2 inch chip M5 (10-core CPU, 10-core GPU), 16GB unified memory, ${storage} SSD, Liquid Retina XDR ProMotion, lên đến 24 giờ xem video.`,
    keySpecs: {
      screen: '14.2" Liquid Retina XDR (3024 x 1964, 254 ppi, 1600 nits HDR)',
      chip: 'Apple M5 (10-core CPU / 10-core GPU)',
      battery: '72.4 Wh (lên đến 24 giờ xem video, 16 giờ lướt web)',
    },
    specs: {
      availability: {
        announced: '2025, October 15',
        status: 'Available from 2025, October 22',
      },
      design: {
        dimensions: '312.6 x 221.2 x 15.5 mm',
        weight_g: 1550,
        biometrics: 'Touch ID',
        keys: 'Backlit Magic Keyboard (78 ANSI or 79 ISO keys, 12 full-height function keys) with Touch ID; Force Touch trackpad',
      },
      display: {
        size_inch: 14.2,
        type: 'Liquid Retina XDR; XDR brightness 1000 nits sustained full screen, 1600 nits peak (HDR content only); SDR brightness up to 1000 nits (outdoor); 1,000,000:1 contrast ratio',
        resolution: '3024 x 1964 native resolution at 254 pixels per inch',
        refresh_rate_hz: 120,
        ppi: 254,
        features:
          'ProMotion adaptive refresh rates up to 120Hz, 1 billion colors, wide color (P3), True Tone, nano-texture display option',
      },
      hardware: {
        chipset: 'Apple M5',
        cpu: '10-core CPU (4 super cores + 6 efficiency cores); 16-core Neural Engine',
        gpu: '10-core GPU with Neural Accelerators and hardware-accelerated ray tracing; 153GB/s memory bandwidth',
        os: 'macOS',
      },
      battery: {
        type: 'Built-in 72.4 Wh lithium-polymer battery',
        charging:
          '70W USB-C Power Adapter and USB-C to MagSafe 3 cable in the box; fast-charge capable with a 96W or higher USB PD power source; up to 24 hours video streaming, up to 16 hours wireless web',
      },
      camera: {
        front_camera: '12MP Center Stage camera with support for Desk View',
        video_recording: '1080p HD video recording',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6E (802.11ax)',
        usb: 'Three Thunderbolt 4 (USB-C) ports (up to 40Gb/s, USB 4, DisplayPort), HDMI port, MagSafe 3 port, SDXC card slot',
        sensors: 'Touch ID, ambient light sensor',
      },
      multimedia: {
        loudspeaker: 'High-fidelity six-speaker sound system with force-cancelling woofers',
        headphone_jack_35mm: true,
        audio_features:
          'Spatial Audio with Dolby Atmos on built-in speakers; studio-quality three-mic array; 3.5 mm headphone jack with high-impedance support; HDMI multichannel audio output',
      },
    },
    sources: {
      availability: MBP_M5_NEWS,
      design: MBP_M5_SUPPORT,
      display: MBP_M5_SUPPORT,
      hardware: MBP_M5_SUPPORT,
      battery: MBP_M5_SUPPORT,
      camera: MBP_M5_SUPPORT,
      connectivity: MBP_M5_SUPPORT,
      multimedia: MBP_M5_SUPPORT,
    },
    aliases: [
      `Apple MacBook Pro 14 inch M5 10CPU 10GPU 16GB/${storage}`,
      `MacBook Pro M5 14 inch ${storage}`,
      `Laptop Apple MacBook Pro M5 14 inch ${storage}`,
    ],
  });
}

function macbookPro14M6(): FlagshipDeviceSeed {
  return laptop({
    brandModelKey: 'apple:macbook-pro-m6-14',
    model: 'MacBook Pro M6 14 inch',
    slugBase: 'apple-macbook-pro-m6-14-inch',
    storageGb: 1024,
    ramGb: 16,
    screenInch: 14.2,
    colors: ['Space Black', 'Silver'],
    description:
      'Apple MacBook Pro 14.2 inch chip M6 (12-core CPU, 12-core GPU), 16GB unified memory, 1TB SSD, Liquid Retina XDR ProMotion, Wi-Fi 7, Bluetooth 6, lên đến 24 giờ xem video.',
    keySpecs: {
      screen: '14.2" Liquid Retina XDR (3024 x 1964, 254 ppi, 1600 nits HDR)',
      chip: 'Apple M6 (12-core CPU / 12-core GPU)',
      battery: '72.4 Wh (lên đến 24 giờ xem video, 16 giờ lướt web)',
    },
    specs: {
      availability: {
        announced: '2026, October 27',
        status: 'Available from 2026, November 6 (pre-orders from 2026, October 28)',
      },
      design: {
        dimensions: '312.6 x 221.2 x 15.5 mm',
        weight_g: 1550,
        biometrics: 'Touch ID',
        keys: 'Backlit Magic Keyboard (78 ANSI or 79 ISO keys, 12 full-height function keys) with Touch ID; Force Touch trackpad',
      },
      display: {
        size_inch: 14.2,
        type: 'Liquid Retina XDR; XDR brightness up to 1000 nits sustained full screen, 1600 nits peak (HDR content only); SDR brightness up to 1000 nits (outdoor); 1,000,000:1 contrast ratio',
        resolution: '3024 x 1964 native resolution at 254 pixels per inch',
        refresh_rate_hz: 120,
        ppi: 254,
        features:
          'ProMotion adaptive refresh rates up to 120Hz, 1 billion colors, P3 wide color gamut, True Tone, nano-texture display option',
      },
      hardware: {
        chipset: 'Apple M6',
        cpu: '12-core CPU (2 super cores + 4 performance cores + 6 efficiency cores); dual 16-core Neural Engine',
        gpu: '12-core GPU; up to 170GB/s memory bandwidth (153GB/s with 16GB)',
        os: 'macOS',
      },
      battery: {
        type: 'Built-in 72.4 Wh lithium-polymer battery',
        charging:
          'USB-C or MagSafe 3; fast-charge capable with a 96W or higher USB PD power source (minimum 60W recommended); up to 24 hours video streaming, up to 16 hours wireless web',
      },
      camera: {
        front_camera: '12MP Center Stage camera with support for Desk View',
        video_recording: '1080p HD video recording',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be)',
        usb: 'Three Thunderbolt 4 (USB-C) ports (up to 40Gb/s, USB 4, DisplayPort), HDMI port, MagSafe 3 port, SDXC card slot',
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
      availability: MBP_M6_NEWS,
      design: MBP_SPECS,
      display: MBP_SPECS,
      hardware: MBP_SPECS,
      battery: MBP_SPECS,
      camera: MBP_SPECS,
      connectivity: MBP_SPECS,
      multimedia: MBP_SPECS,
    },
    aliases: [
      'Apple MacBook Pro M6 14 inch 12CPU 12GPU 16GB/1TB',
      'MacBook Pro M6 14 inch 1TB',
      'Laptop Apple MacBook Pro M6 14 inch 1TB',
    ],
  });
}

export const SOURCED_SEEDS_WAVE1_TABLETS: FlagshipDeviceSeed[] = [
  ipadA16(128),
  ipadA16(256),
  ipadAir(11, 128),
  ipadAir(11, 256),
  ipadAir(13, 128),
  ipadMini8(128),
  ipadMini8(256),
  ipadMini8(512),
  ipadMini7(128),
  ipadMini7(256),
  ipadPro13(),
];

export const SOURCED_SEEDS_WAVE1_LAPTOPS: FlagshipDeviceSeed[] = [
  macbookAir(13, 512),
  macbookAir(13, 1024),
  macbookAir(15, 512),
  macbookAir(15, 1024),
  macbookNeo(256),
  macbookNeo(512),
  macbookPro14M5(512),
  macbookPro14M5(1024),
  macbookPro14M6(),
];

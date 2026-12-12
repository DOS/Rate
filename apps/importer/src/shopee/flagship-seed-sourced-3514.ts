import type { FlagshipDeviceSeed } from './flagship-seed-data.js';
import { ipadAir } from './flagship-seed-sourced-wave1-tablets-laptops.js';
import { SOURCED_SEEDS_WAVE2_PHONES } from './flagship-seed-sourced-wave2-phones.js';
import { SOURCED_SEEDS_WAVE2_TABLETS } from './flagship-seed-sourced-wave2-tablets-laptops.js';

/**
 * Sourced seeds for the sized masters the #3492 drafts were missing (DOS/Rate#3514). Spec-only,
 * like every seed: no listing, price, merchant or review. The three seeds that still need to be
 * inserted as drafts and published via `publish-masters --only` (`oppo:a7-pro:128gb`,
 * `samsung:galaxy-tab-s10-fe:256gb`, `samsung:galaxy-tab-a11-wi-fi:64gb`) each carry one verified
 * official manufacturer picture because `publish-masters` seed mode refuses a seed with no image
 * (DOS/Rate#1756, #3664). `apple:ipad-air-m4-13:1024gb` keeps `images: []` from `ipadAir(13, 1024)`
 * because its master is already published on Production with crawled images and a scoped
 * `backfill-specs` update must not overwrite them. Each seed reuses the sourced seed of the
 * sibling storage size and changes only what the manufacturer's pages tie to the size, so every
 * spec group keeps the source URL it already has.
 *
 * - `apple:ipad-air-m4-13:1024gb`: `ipadAir(13, 1024)`. Apple's Vietnam, US and support pages
 *   state one spec set for every storage (12GB unified memory, 8-core CPU, 9-core GPU, 616 g,
 *   36.59 Wh) and list 128GB, 256GB, 512GB and 1TB; apple.com/vn/shop/buy-ipad/ipad-air sells the
 *   13-inch Wi-Fi 1TB. Nothing in the helper depends on the storage.
 * - `oppo:a7-pro:128gb`: oppo.com/vn/smartphones/series-a/a7-pro-5g/specs/ lists three
 *   configurations (6GB+256GB, 8GB+128GB, 8GB+256GB) and one value set for LPDDR4X and UFS 2.2,
 *   so 128GB is the 8GB model (`ram_gb` 8) and every other spec is the 256GB seed's.
 * - `samsung:galaxy-tab-s10-fe:256gb`: samsung.com/vn sells the Wi-Fi Tab S10 FE (SM-X520N) at
 *   12GB + 256GB. Diffed row by row, the 256GB Wi-Fi page differs from the 128GB one only in RAM
 *   (12GB), storage (256GB) and available storage, so the 128GB seed's values hold and its
 *   Samsung Vietnam citations move to the 256GB page. Like the 128GB seed the key covers Wi-Fi and
 *   5G titles: no cellular value, no weight (497 g Wi-Fi, 500 g 5G). No alias claims a 5G 256GB
 *   model: the 12GB + 256GB pairing is sourced for the Wi-Fi model only.
 * - `samsung:galaxy-tab-a11-wi-fi:64gb`: the Tab A11 Wi-Fi (SM-X133N) is a separate model from the
 *   LTE one (SM-X135G, `samsung:galaxy-tab-a11:64gb`): the Vietnam pages differ in weight (335 g
 *   vs 337 g), have no bands or SIM row, and list no proximity sensor. The normalizer keys the two
 *   apart since #3514. Every Samsung Vietnam citation moves to the Wi-Fi 4GB + 64GB page; the
 *   chipset, OS and charging figures keep the Notebookcheck sources of the LTE seed (the Wi-Fi
 *   page states none of the three, and the models share them).
 */

function clone<T>(value: T): T {
  return structuredClone(value);
}

function findSeed(seeds: readonly FlagshipDeviceSeed[], modelKey: string): FlagshipDeviceSeed {
  const seed = seeds.find(s => s.model_key === modelKey);
  if (!seed) throw new Error(`flagship-seed-sourced-3514: no seed for ${modelKey}`);
  return seed;
}

function oppoA7Pro128(): FlagshipDeviceSeed {
  const base = clone(findSeed(SOURCED_SEEDS_WAVE2_PHONES, 'oppo:a7-pro:256gb'));
  const specs = base.specifications as Record<string, Record<string, unknown>>;
  return {
    ...base,
    variant_name: '128GB',
    model_key: 'oppo:a7-pro:128gb',
    name: 'OPPO A7 Pro 128GB',
    slug: 'oppo-a7-pro-128gb',
    description: base.description.replace(
      'OPPO A7 Pro 5G (CPH2931):',
      'OPPO A7 Pro 5G (CPH2931) 8GB/128GB:'
    ),
    ram_gb: 8,
    storage_gb: 128,
    // One picture, OPPO Vietnam's own og:image for A7 Pro 5G: `publish-masters` seed mode refuses
    // a seed with no image (DOS/Rate#1756, #3514).
    images: [
      'https://www.oppo.com/content/dam/oppo_com/common/mkt/v2-2/oppo-a7-pro-serice-en/list-page/a7-pro/480-600-blue.png',
    ],
    key_specs: { ...base.key_specs, ram: '8GB', storage: '128GB' },
    specifications: {
      ...base.specifications,
      hardware: { ...specs.hardware, ram_gb: 8, storage_gb: 128 },
    },
    aliases: [
      'OPPO A7 Pro 5G 8GB/128GB',
      'Điện thoại OPPO A7 Pro 128GB',
      'Điện thoại OPPO A7 Pro 5G 8GB/128GB',
    ],
  };
}

const VN_TABLETS = 'https://www.samsung.com/vn/tablets/';
const VN_S10FE_WIFI_128 = `${VN_TABLETS}galaxy-tab-s/galaxy-tab-s10-fe-blue-128gb-sm-x520nlbaxxv/`;
const VN_S10FE_WIFI_256 = `${VN_TABLETS}galaxy-tab-s/galaxy-tab-s10-fe-blue-256gb-sm-x520nlbexxv/`;
const VN_A11_LTE_PAGE = `${VN_TABLETS}galaxy-tab-a/galaxy-tab-a11-gray-128gb-sm-x135gzaexev/`;
const VN_A11_WIFI = `${VN_TABLETS}galaxy-tab-a/galaxy-tab-a11-gray-64gb-sm-x133nzaaxev/`;

/** The source map with every URL equal to `from` replaced by `to`. */
function moveSources(
  sources: Readonly<Record<string, string>> | undefined,
  from: string,
  to: string
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(sources ?? {}).map(([path, url]) => [path, url === from ? to : url])
  );
}

function galaxyTabS10Fe256(): FlagshipDeviceSeed {
  const base = clone(findSeed(SOURCED_SEEDS_WAVE2_TABLETS, 'samsung:galaxy-tab-s10-fe:128gb'));
  const specs = base.specifications as Record<string, Record<string, unknown>>;
  return {
    ...base,
    variant_name: '256GB',
    model_key: 'samsung:galaxy-tab-s10-fe:256gb',
    name: 'Samsung Galaxy Tab S10 FE 256GB',
    slug: 'samsung-galaxy-tab-s10-fe-256gb',
    description: base.description.replace('8GB/128GB', '12GB/256GB'),
    ram_gb: 12,
    storage_gb: 256,
    // One picture, Samsung Vietnam's own gallery image of SKU SM-X520NLBEXXV: `publish-masters`
    // seed mode refuses a seed with no image (DOS/Rate#1756, #3514).
    images: [
      'https://images.samsung.com/is/image/samsung/p6pim/vn/sm-x520nlbexxv/gallery/vn-galaxy-tab-s10-fe-sm-x526-sm-x520nlbexxv-thumb-545766200',
    ],
    key_specs: { ...base.key_specs, ram: '12GB', storage: '256GB' },
    specifications: {
      ...base.specifications,
      hardware: { ...specs.hardware, ram_gb: 12, storage_gb: 256 },
      regulatory: { certifications: 'Samsung Vietnam page SKU SM-X520NLBEXXV (Wi-Fi)' },
    },
    sources: {
      ...moveSources(base.sources, VN_S10FE_WIFI_128, VN_S10FE_WIFI_256),
      // The global release states 8GB + 128GB only; the 12GB RAM is on the 256GB page.
      'hardware.ram_gb': VN_S10FE_WIFI_256,
    },
    aliases: [
      'Samsung Galaxy Tab S10 FE Wifi 12GB/256GB',
      'Máy tính bảng Samsung Galaxy Tab S10 FE 256GB',
    ],
  };
}

function galaxyTabA11WiFi64(): FlagshipDeviceSeed {
  const base = clone(findSeed(SOURCED_SEEDS_WAVE2_TABLETS, 'samsung:galaxy-tab-a11:64gb'));
  const specs = base.specifications as Record<string, Record<string, unknown>>;
  return {
    ...base,
    model: 'Galaxy Tab A11 Wi-Fi',
    name: 'Samsung Galaxy Tab A11 Wi-Fi 64GB',
    slug: 'samsung-galaxy-tab-a11-wi-fi-64gb',
    model_key: 'samsung:galaxy-tab-a11-wi-fi:64gb',
    description: base.description.replace('Tab A11 LTE', 'Tab A11 Wi-Fi'),
    specifications: {
      ...base.specifications,
      design: { ...specs.design, weight_g: 335 },
      connectivity: { ...specs.connectivity, sensors: 'Accelerometer, geomagnetic, light' },
      regulatory: { certifications: 'Samsung Vietnam page SKU SM-X133NZAAXEV (Wi-Fi)' },
    },
    // One picture, Samsung Vietnam's own gallery image of the Wi-Fi SKU: `publish-masters` seed
    // mode refuses a seed with no image (DOS/Rate#1756, #3664).
    images: [
      'https://images.samsung.com/is/image/samsung/p6pim/vn/sm-x133nzaaxev/gallery/vn-galaxy-tab-a11-sm-x130-567465-sm-x133nzaaxev-thumb-549483630',
    ],
    sources: moveSources(base.sources, VN_A11_LTE_PAGE, VN_A11_WIFI),
    aliases: [
      'Samsung Galaxy Tab A11 Wifi 4GB/64GB',
      'Máy tính bảng Samsung Galaxy Tab A11 Wifi 4GB/64GB',
      'Samsung Galaxy Tab A11 Wi-Fi 64GB',
    ],
  };
}

export const SOURCED_SEEDS_3514: FlagshipDeviceSeed[] = [
  ipadAir(13, 1024),
  oppoA7Pro128(),
  galaxyTabS10Fe256(),
  galaxyTabA11WiFi64(),
];

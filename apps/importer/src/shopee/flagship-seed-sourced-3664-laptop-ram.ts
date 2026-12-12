import type { FlagshipDeviceSeed } from './flagship-seed-data.js';
import { SOURCED_SEEDS_WAVE1_LAPTOPS } from './flagship-seed-sourced-wave1-tablets-laptops.js';
import { SOURCED_SEEDS_WAVE2_LAPTOPS } from './flagship-seed-sourced-wave2-tablets-laptops.js';

/**
 * Sourced seeds for the 11 laptop RAM-variant keys of DOS/Rate#3608 (DOS/Rate#3664). The Vietnam
 * chains sell the 13 and 15 inch MacBook Air M5 and the 14 inch MacBook Pro M5, M5 Pro and M6
 * with more unified memory than the base configuration; the normalizer keys each RAM (or each
 * M5 Pro CPU/GPU option) apart, so each gets its own master, and a core device master publishes
 * only from a fully sourced seed (AGENTS.md section 0.9, DOS/Rate#3487).
 *
 * Spec-only, like every seed: no listing, price, merchant or review. Each seed reuses the
 * sourced seed of the master it splits from (wave 1 and wave 2 laptops) and changes only what
 * Apple's pages tie to the RAM or chip option, so every spec group keeps the Apple URL it
 * already has. Read on 2026-12-12:
 * - apple.com/macbook-air/specs: the 13 and 15 inch M5 Air list 16GB configurable to 24GB or
 *   32GB, and 24GB configurable to 32GB; one memory bandwidth for the chip (153GB/s). The
 *   13 inch 512GB model starts with the 8-core GPU and is configurable to the 10-core GPU; the
 *   page does not tie the GPU to the memory, so the 512GB 24GB seed states both GPU options.
 * - support.apple.com/en-us/125405 (14 inch MacBook Pro M5): 16GB, 24GB or 32GB unified memory,
 *   one 10-core GPU, 153GB/s.
 * - apple.com/macbook-pro/specs: the 14 inch M5 Pro lists "24GB or 48GB" with the 15-core CPU
 *   and 16-core GPU, and "24GB, 48GB, or 64GB" with the 18-core CPU and 20-core GPU, 307GB/s
 *   for the chip, and the 70W adapter with 15 cores and the 96W adapter with 18 cores (as the
 *   wave 2 seeds). The M6 lists 16GB, "24GB or 32GB", 153GB/s with 16GB and 170GB/s with 24GB
 *   or 32GB.
 *
 * Left out on purpose, as in the seeds they clone: values no Apple page states (retail price,
 * battery capacity in mAh), template fields, and every listing-side fact.
 *
 * Each seed has one image, an apple.com picture (the og:image of its product page; the M5 and
 * M5 Pro seeds use the chip-neutral MacBook Pro line shot, not the M6 hero), because `publish-masters` seed mode refuses a seed with no image (DOS/Rate#1756).
 */

const AIR_IMAGE =
  'https://www.apple.com/v/macbook-air/specs/c/images/meta/macbook_air_mx__b3mret024os2_og.png';
/** The 14 and 16 inch MacBook Pro line shot of apple.com/macbook-pro: shows no chip name. */
const PRO_IMAGE =
  'https://www.apple.com/v/macbook-pro/b/images/meta/mbp_splitter__c9bpyxdvy6eu_og.png';
/** The apple.com MacBook Pro specs hero, which reads "M6": only the M6 seeds use it. */
const M6_IMAGE =
  'https://www.apple.com/v/macbook-pro/liquid-retina-xdr-display/specs/e/images/meta/macbook-pro__cbx23ubsuefm_og.png';

function findSeed(seeds: readonly FlagshipDeviceSeed[], modelKey: string): FlagshipDeviceSeed {
  const seed = seeds.find(s => s.model_key === modelKey);
  if (!seed) throw new Error(`flagship-seed-sourced-3664: no seed for ${modelKey}`);
  return seed;
}

const LAPTOP_BASES: readonly FlagshipDeviceSeed[] = [
  ...SOURCED_SEEDS_WAVE1_LAPTOPS,
  ...SOURCED_SEEDS_WAVE2_LAPTOPS,
];

interface RamVariant {
  /** The seed this one splits from (its model_key). */
  readonly from: string;
  /** The key's model segment, for example `macbook-air-m5-13-24gb-ram`. */
  readonly keyPart: string;
  readonly model: string;
  readonly ramGb: number;
  readonly image: string;
  /** What changes besides the memory, as replacements on the cloned seed. */
  readonly chipLine?: string;
  readonly cpu?: string;
  readonly gpu?: string;
  readonly adapterW?: number;
  /** Text of the cloned description that names the base configuration, and its replacement. */
  readonly descriptionFrom: string;
  readonly descriptionTo: string;
  readonly aliases: readonly string[];
}

function ramVariant(spec: RamVariant): FlagshipDeviceSeed {
  const base = structuredClone(findSeed(LAPTOP_BASES, spec.from));
  const storage = base.variant_name;
  const specs = base.specifications;
  const hardware = { ...specs.hardware, ram_gb: spec.ramGb };
  if (spec.cpu) hardware.cpu = spec.cpu;
  if (spec.gpu) hardware.gpu = spec.gpu;
  const battery = { ...specs.battery };
  if (spec.adapterW !== undefined && battery.charging) {
    battery.charging = battery.charging.replace(
      /\d+W USB-C Power Adapter/,
      `${spec.adapterW}W USB-C Power Adapter`
    );
  }
  const [brandPart, itemPart, variantPart] = spec.from.split(':') as [string, string, string];
  const key = `${brandPart}:${spec.keyPart}:${variantPart}`;
  const slugBase = base.slug.replace(/-\d+gb$/, '');
  const suffix = spec.keyPart.slice(itemPart.length);
  if (!base.description.includes(spec.descriptionFrom)) {
    throw new Error(`flagship-seed-sourced-3664: ${spec.from} description has no base text`);
  }
  return {
    ...base,
    model: spec.model,
    model_key: key,
    name: `Apple ${spec.model} ${storage}`,
    slug: `${slugBase}${suffix}-${base.storage_gb}gb`,
    description: base.description.replace(spec.descriptionFrom, spec.descriptionTo),
    ram_gb: spec.ramGb,
    images: [spec.image],
    key_specs: {
      ...base.key_specs,
      ram: `${spec.ramGb}GB`,
      ...(spec.chipLine ? { chip: spec.chipLine } : {}),
    },
    specifications: { ...specs, hardware, battery },
    aliases: spec.aliases,
  };
}

const AIR_GPU_OPTIONS =
  '8-core GPU, configurable to 10-core GPU, with Neural Accelerators and hardware-accelerated ray tracing; 153GB/s memory bandwidth';
const M5_PRO_18C = '18-core CPU (6 super cores + 12 performance cores); 16-core Neural Engine';
const M5_PRO_20G =
  '20-core GPU with Neural Accelerators and hardware-accelerated ray tracing; 307GB/s memory bandwidth';
const M6_GPU = '12-core GPU; 170GB/s memory bandwidth (153GB/s with 16GB)';

const AIR_DESC_16 = '16GB unified memory';

const air = (
  size: 13 | 15,
  ramGb: 24 | 32,
  storageGb: 512 | 1024,
  extra: Partial<RamVariant> = {}
): FlagshipDeviceSeed => {
  const storage = storageGb === 1024 ? '1TB' : `${storageGb}GB`;
  return ramVariant({
    from: `apple:macbook-air-m5-${size}:${storageGb}gb`,
    keyPart: `macbook-air-m5-${size}-${ramGb}gb-ram`,
    model: `MacBook Air M5 ${size} inch ${ramGb}GB RAM`,
    ramGb,
    image: AIR_IMAGE,
    descriptionFrom: AIR_DESC_16,
    descriptionTo: `${ramGb}GB unified memory`,
    aliases: [
      `Apple MacBook Air M5 ${size} inch 10CPU 10GPU ${ramGb}GB/${storage}`,
      `MacBook Air ${size} inch M5 ${ramGb}GB/${storage}`,
      `Laptop Apple MacBook Air M5 ${size} inch ${ramGb}GB RAM ${storage}`,
    ],
    ...extra,
  });
};

export const SOURCED_SEEDS_3664_LAPTOP_RAM: FlagshipDeviceSeed[] = [
  air(13, 24, 1024),
  air(13, 32, 1024),
  // The 512GB 13 inch Air starts with the 8-core GPU; the page does not tie the GPU to the RAM.
  air(13, 24, 512, {
    gpu: AIR_GPU_OPTIONS,
    chipLine: 'Apple M5 (10-core CPU / 8-core or 10-core GPU)',
    descriptionFrom: '8-core GPU), 16GB unified memory',
    descriptionTo: '8-core or 10-core GPU), 24GB unified memory',
  }),
  air(15, 24, 1024),
  air(15, 32, 512),
  ramVariant({
    from: 'apple:macbook-pro-m5-14:1024gb',
    keyPart: 'macbook-pro-m5-14-24gb-ram',
    model: 'MacBook Pro M5 14 inch 24GB RAM',
    ramGb: 24,
    image: PRO_IMAGE,
    descriptionFrom: '16GB unified memory',
    descriptionTo: '24GB unified memory',
    aliases: [
      'Apple MacBook Pro M5 14 inch 10CPU 10GPU 24GB/1TB',
      'MacBook Pro 14 inch M5 24GB/1TB',
      'Laptop Apple MacBook Pro M5 14 inch 24GB RAM 1TB',
    ],
  }),
  ramVariant({
    from: 'apple:macbook-pro-m5-pro-14:1024gb',
    keyPart: 'macbook-pro-m5-pro-14-18cpu-20gpu',
    model: 'MacBook Pro M5 Pro 14 inch 18CPU 20GPU',
    ramGb: 24,
    image: PRO_IMAGE,
    chipLine: 'Apple M5 Pro (18-core CPU / 20-core GPU)',
    cpu: M5_PRO_18C,
    gpu: M5_PRO_20G,
    adapterW: 96,
    descriptionFrom: '15-core CPU, 16-core GPU',
    descriptionTo: '18-core CPU, 20-core GPU',
    aliases: [
      'Apple MacBook Pro 14 inch M5 Pro 18CPU 20GPU 24GB/1TB',
      'MacBook Pro 14 M5 Pro 18CPU/20GPU/24GB/1TB',
      'Laptop Apple MacBook Pro M5 Pro 14 inch 18CPU 20GPU 1TB',
    ],
  }),
  ramVariant({
    from: 'apple:macbook-pro-m5-pro-14:1024gb',
    keyPart: 'macbook-pro-m5-pro-14-18cpu-20gpu-48gb',
    model: 'MacBook Pro M5 Pro 14 inch 18CPU 20GPU 48GB',
    ramGb: 48,
    image: PRO_IMAGE,
    chipLine: 'Apple M5 Pro (18-core CPU / 20-core GPU)',
    cpu: M5_PRO_18C,
    gpu: M5_PRO_20G,
    adapterW: 96,
    descriptionFrom: '15-core CPU, 16-core GPU), 24GB unified memory',
    descriptionTo: '18-core CPU, 20-core GPU), 48GB unified memory',
    aliases: [
      'Apple MacBook Pro 14 inch M5 Pro 18CPU 20GPU 48GB/1TB',
      'MacBook Pro PROLED XDR 14 inch M5 Pro 18CPU 20GPU 48GB/1TB',
      'Laptop Apple MacBook Pro M5 Pro 14 inch 18CPU 20GPU 48GB 1TB',
    ],
  }),
  ramVariant({
    from: 'apple:macbook-pro-m5-pro-14:1024gb',
    keyPart: 'macbook-pro-m5-pro-14-48gb',
    model: 'MacBook Pro M5 Pro 14 inch 48GB',
    ramGb: 48,
    image: PRO_IMAGE,
    descriptionFrom: '24GB unified memory',
    descriptionTo: '48GB unified memory',
    aliases: [
      'Apple MacBook Pro 14 inch M5 Pro 15CPU 16GPU 48GB/1TB',
      'MacBook Pro 14 inch M5 Pro 48GB/1TB',
      'Laptop Apple MacBook Pro M5 Pro 14 inch 48GB 1TB',
    ],
  }),
  ...([32, 24] as const).map(ramGb =>
    ramVariant({
      from: 'apple:macbook-pro-m6-14:1024gb',
      keyPart: `macbook-pro-m6-14-${ramGb}gb-ram`,
      model: `MacBook Pro M6 14 inch ${ramGb}GB RAM`,
      ramGb,
      image: M6_IMAGE,
      gpu: M6_GPU,
      descriptionFrom: '16GB unified memory',
      descriptionTo: `${ramGb}GB unified memory`,
      aliases: [
        `Apple MacBook Pro M6 14 inch 12CPU 12GPU ${ramGb}GB/1TB`,
        `MacBook Pro 14 inch M6 ${ramGb}GB/1TB`,
        `Laptop Apple MacBook Pro M6 14 inch ${ramGb}GB RAM 1TB`,
      ],
    })
  ),
];

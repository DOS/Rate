/**
 * Sourced pictures for the published masters that have no working image (DOS/Rate#3159).
 *
 * cellphones.com.vn moved its image files from `/media/catalog/product/...` to
 * `/x/media/catalog/product/...`: every stored URL on the old path answers 404, and the masters
 * below, with every listing they have, hold only old-path URLs. Each entry names the cellphones
 * product page that is already linked to the master as one of its listings (`sourceUrl`) and the
 * picture that page shows, on the path that works today (`imageUrls`, first = the thumbnail). The
 * page's `og:image` is the same file; its `/x/media//` spelling answers 404, so the `/x/media/catalog/`
 * spelling is the one listed. No hotlink problem: the CDN answers 200 without a referer or a
 * browser user agent, and the image is served as it is (no Vercel Image Optimization).
 *
 * `set-images-from-sources.ts` applies the list; `--check-sources` probes every URL (HTTP 200 and an
 * image content type) without a database. Checked 2026-12-06.
 */

export interface MasterImageSource {
  /** `rate.master_products.slug` of the published master. */
  readonly slug: string;
  /** Its `model_key`: the job refuses a master whose key is another one. */
  readonly modelKey: string;
  /** The product page (a listing already linked to the master) the picture comes from. */
  readonly sourceUrl: string;
  /** Working image URLs, best first; the first becomes the thumbnail. */
  readonly imageUrls: readonly string[];
}

const CDN = 'https://cdn2.cellphones.com.vn/x/media/catalog/product';
const SITE = 'https://cellphones.com.vn';

export const MASTER_IMAGE_SOURCES: readonly MasterImageSource[] = [
  {
    slug: 'asus-zenscreen-mb169ck',
    modelKey: 'asus:zenscreen-mb169ck:unknown',
    sourceUrl: `${SITE}/man-hinh-di-dong-asus-zenscreen-mb169ck-16-inch.html`,
    imageUrls: [`${CDN}/g/r/group_954.png`],
  },
  {
    slug: 'dji-4k-chong-rung-osmo-pocket-4p-standard',
    modelKey: 'dji:4k-chong-rung-osmo-pocket-4p-standard:unknown',
    sourceUrl: `${SITE}/dji-osmo-pocket-4-pro-standard-combo.html`,
    imageUrls: [`${CDN}/d/j/dji-osmo-pocket-4-pro-standard-combo_2.png`],
  },
  {
    slug: 'dji-4k-chong-rung-osmo-pocket-4p-vlog',
    modelKey: 'dji:4k-chong-rung-osmo-pocket-4p-vlog:unknown',
    sourceUrl: `${SITE}/dji-osmo-pocket-4-pro-advanced-combo.html`,
    imageUrls: [`${CDN}/d/j/dji-osmo-pocket-4-pro-advanced-combo_2.png`],
  },
  {
    slug: 'dji-camera-osmo-action-4',
    modelKey: 'dji:camera-osmo-action-4:unknown',
    sourceUrl: `${SITE}/camera-hanh-dong-dji-action-4.html`,
    imageUrls: [`${CDN}/c/a/camera-hanh-dong-dji-action-4_12_.png`],
  },
  {
    slug: 'dji-camera-osmo-pocket-2',
    modelKey: 'dji:camera-osmo-pocket-2:unknown',
    sourceUrl: `${SITE}/may-quay-chong-rung-dji-osmo-pocket-2-4k.html`,
    imageUrls: [
      `${CDN}/m/a/may-quay-chong-rung-dji-osmo-pocket-2-4k-4.jpg`,
      `${CDN}/m/a/may-quay-chong-rung-dji-osmo-pocket-2-4k.jpg`,
    ],
  },
  {
    slug: 'dji-osmo-action-3-adventure-combo',
    modelKey: 'dji:osmo-action-3-adventure-combo:unknown',
    sourceUrl: `${SITE}/camera-hanh-dong-dji-osmo-action-3-combo.html`,
    imageUrls: [`${CDN}/c/a/camera_h_nh_tr_nh_1__1.png`],
  },
  {
    slug: 'dji-osmo-action-3-standard',
    modelKey: 'dji:osmo-action-3-standard:unknown',
    sourceUrl: `${SITE}/camera-hanh-dong-dji-osmo-action-3.html`,
    imageUrls: [`${CDN}/c/a/camera_h_nh_tr_nh_1_.png`],
  },
  {
    slug: 'dji-osmo-action-5-pro-standard',
    modelKey: 'dji:osmo-action-5-pro-standard:unknown',
    sourceUrl: `${SITE}/camera-hanh-dong-dji-action-5-pro-standard.html`,
    imageUrls: [`${CDN}/c/a/camera-hanh-dong-dji-action-5-pro-standard.png`],
  },
  {
    slug: 'e-dra-epm16f60',
    modelKey: 'e-dra:epm16f60:unknown',
    sourceUrl: `${SITE}/man-hinh-di-dong-e-dra-epm16f60-16-inch.html`,
    imageUrls: [`${CDN}/g/r/group_907_1.png`],
  },
  {
    slug: 'gopro-camera-hanh-trinh-hero-13-creator',
    modelKey: 'gopro:camera-hanh-trinh-hero-13-creator:unknown',
    sourceUrl: `${SITE}/camera-hanh-trinh-gopro-hero-13-creator-edition-black.html`,
    imageUrls: [`${CDN}/g/r/group_573.png`],
  },
  {
    slug: 'msi-pro-mp165-e6',
    modelKey: 'msi:pro-mp165-e6:unknown',
    sourceUrl: `${SITE}/man-hinh-di-dong-msi-pro-mp165-e6-16-inch.html`,
    imageUrls: [`${CDN}/g/r/group_921_3_.png`],
  },
  {
    slug: 'samsung-odyssey-g4-g40h-ls25hg400eexxv',
    modelKey: 'samsung:odyssey-g4-g40h-ls25hg400eexxv:unknown',
    sourceUrl: `${SITE}/man-hinh-samsung-odyssey-g4-g40h-ls25hg400eexxv-25-inch.html`,
    imageUrls: [`${CDN}/g/r/group_880_1_14.png`],
  },
  {
    slug: 'samsung-odyssey-g4-g40h-ls27hg400eexxv',
    modelKey: 'samsung:odyssey-g4-g40h-ls27hg400eexxv:unknown',
    sourceUrl: `${SITE}/man-hinh-gaming-samsung-odyssey-g4-g40h-ls27hg400eexxv-27-inch.html`,
    imageUrls: [`${CDN}/g/r/group_880_1_13.png`],
  },
];

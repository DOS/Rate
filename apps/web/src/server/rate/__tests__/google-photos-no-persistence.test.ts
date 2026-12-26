import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { getPlaceGooglePlaceId } from '../place-google-id';

const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');

// Google's terms forbid keeping Places photos (DOS/Rate#3575): only the place id may be stored.
describe('google photo bridge keeps nothing (DOS/Rate#3575)', () => {
  const files = {
    client: read('../google-places-photos.ts'),
    loader: read('../place-photo-bridge-loader.ts'),
    api: read('../place-google-photos-api.ts'),
    ui: read('../../../components/product/PlaceGooglePhotos.tsx'),
  };

  it('writes to no database, storage, file or persistent cache', () => {
    const forbidden = [
      /\.insert\(/,
      /\.update\(/,
      /\.upsert\(/,
      /(?<!inFlight)\.delete\(/,
      /\.rpc\(/,
      /\.storage\b/,
      /unstable_cache|withRateDataCache|revalidateTag|revalidatePath/,
      /from 'node:fs|from 'fs'|writeFile/,
      /localStorage|sessionStorage|indexedDB|caches\.open/,
    ];
    for (const [name, source] of Object.entries(files)) {
      for (const re of forbidden) {
        assert.ok(!re.test(source), `${name} must not match ${re}`);
      }
    }
  });

  it("talks to Google over plain Node http (not Next's patched fetch) and answers the gallery as private no-store", () => {
    // Next's patched fetch would treat an uncached call during the cached place page render as a
    // dynamic bailout, or keep the Google answer in its data cache.
    assert.match(files.client, /deps\.fetchImpl \?\? createNodeFetch\(\)/);
    assert.ok(!/cache: 'no-store'|next: \{/.test(files.client));
    assert.match(files.api, /private, no-store/);
  });

  it('counts approved place uploads as own photos on the page and in the gallery route', () => {
    const route = read('../place-google-photos-api.ts');
    assert.match(route, /getPlacePhotosSummaryResult/);
    assert.match(route, /ownPhotoCount/);
    assert.match(route, /approvedPhotoCount/);
    const page = read('../../../app/[locale]/smartphones/[slug]/page.tsx');
    assert.match(page, /approvedPhotoCount: uploads\.ownPhotoCount/);
  });

  it('keeps the key on the server', () => {
    assert.ok(!/NEXT_PUBLIC_GOOGLE/.test(files.client + files.ui));
    assert.ok(
      !/GOOGLE_PLACES_SERVER_KEY/.test(files.ui),
      'the client component never names the key'
    );
    assert.match(files.client, /import '.\/server-only'/);
  });
});

describe('place google id read', () => {
  const uuid = '3f1c2a52-8c60-4d7e-9a53-0e4d6a1b2c3d';
  const client = (result: {
    data: unknown;
    error: { message: string } | null;
  }) =>
    ({
      from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => result }) }),
      }),
    }) as never;

  it('returns a valid id', async () => {
    const id = await getPlaceGooglePlaceId(uuid, {
      client: client({
        data: { google_place_id: 'ChIJN1t_tDeuEmsRUsoyG83frY4' },
        error: null,
      }),
    });
    assert.equal(id, 'ChIJN1t_tDeuEmsRUsoyG83frY4');
  });

  it('is null, not an error, when the column does not exist yet or the value is malformed', async () => {
    const missingColumn = await getPlaceGooglePlaceId(uuid, {
      client: client({
        data: null,
        error: {
          message: 'column place_details.google_place_id does not exist',
        },
      }),
    });
    assert.equal(missingColumn, null);
    const bad = await getPlaceGooglePlaceId(uuid, {
      client: client({ data: { google_place_id: '../x' }, error: null }),
    });
    assert.equal(bad, null);
    assert.equal(await getPlaceGooglePlaceId('not-a-uuid'), null);
  });
});

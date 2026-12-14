import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import ProductImage from '../elementary/ProductImage';

// DOS/Rate#2915, #887: a store CDN answers some product images with an HTML 403/404 page, which
// Chrome blocks (ERR_BLOCKED_BY_ORB). Every product thumbnail must go through ProductImage so a
// refused image gives way to its fallback instead of a broken-image icon.

const webSrc = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(webSrc, rel), 'utf8');

test('ProductImage renders the fallback when there is no image, and the image otherwise', () => {
  const none = renderToStaticMarkup(
    <ProductImage src={null} fallback={<i data-testid="fb" />} />
  );
  assert.match(none, /data-testid="fb"/);
  assert.doesNotMatch(none, /<img/);

  const one = renderToStaticMarkup(
    <ProductImage
      src="https://cdn.tgdd.vn/a.jpg"
      alt="a"
      fallback={<i data-testid="fb" />}
    />
  );
  assert.match(one, /<img[^>]+src="https:\/\/cdn\.tgdd\.vn\/a\.jpg"/);
  assert.doesNotMatch(one, /data-testid="fb"/);
});

test('product thumbnails on the product page, merchant page and hero search use ProductImage', () => {
  for (const [file, imgComponentCount] of [
    ['app/[locale]/smartphones/[slug]/page.tsx', 2],
    ['app/[locale]/merchants/[id]/page.tsx', 1],
    ['components/home/HeroSearchInspector.tsx', 1],
    ['components/home/HeroInspectPanel.tsx', 1],
  ] as const) {
    const source = read(file);
    assert.match(
      source,
      /import ProductImage from '@\/components\/elementary\/ProductImage'/,
      file
    );
    const uses = source.match(/<ProductImage\b/g)?.length ?? 0;
    assert.ok(uses >= imgComponentCount, `${file}: ${uses} ProductImage uses`);
    // The thumbnails these files used to render as a bare <img>.
    assert.doesNotMatch(source, /<img\s[^>]*alt=\{peerDisplayName\}/s, file);
    assert.doesNotMatch(source, /<img\s[^>]*alt=\{itemDisplayName\}/s, file);
    assert.doesNotMatch(source, /<img\s[^>]*className=\{styles\.img\}/s, file);
  }
});

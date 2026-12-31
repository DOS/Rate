import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import enMessages from '../../../../locales/en.json';
import { compareProductFallbackSrcs } from '../CompareHubSsrFacade';
import CompareStickyHeader, {
  type CompareStickyHeaderItem,
} from '../CompareStickyHeader';

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const compareDir = path.resolve(__dirname, '..');

function readCompareFile(fileName: string): string {
  return fs.readFileSync(path.join(compareDir, fileName), 'utf8');
}

test('compareProductFallbackSrcs filters primary, deduplicates, sanitizes, and caps at 6', () => {
  const product = {
    thumbnail: 'https://cdn.example.com/primary.jpg',
    images: [
      'https://cdn.example.com/primary.jpg',
      ' https://cdn.example.com/backup-1.jpg ',
      'https://cdn.example.com/backup-1.jpg',
      '[object Object]',
      'javascript:alert(1)',
      'data:image/svg+xml,<svg/>',
      'http://localhost/secret.png',
      'http://169.254.169.254/latest',
      'https://user:pass@cdn.example.com/auth.jpg',
      'https://cdn.example.com/\uD800.jpg',
      '/../etc/passwd',
      'https://cdn.example.com/backup-2.jpg',
      '/img/devices/custom-fallback.jpg',
      'https://cdn.example.com/backup-3.jpg',
      'https://cdn.example.com/backup-4.jpg',
      'https://cdn.example.com/backup-5.jpg',
      'https://cdn.example.com/backup-6.jpg',
    ],
  } as unknown as Pick<MasterProduct, 'thumbnail' | 'images'>;

  assert.deepEqual(
    compareProductFallbackSrcs(product, 'https://cdn.example.com/primary.jpg'),
    [
      'https://cdn.example.com/backup-1.jpg',
      'https://cdn.example.com/backup-2.jpg',
      '/img/devices/custom-fallback.jpg',
      'https://cdn.example.com/backup-3.jpg',
      'https://cdn.example.com/backup-4.jpg',
      'https://cdn.example.com/backup-5.jpg',
    ]
  );

  // When primary differs from thumbnail (e.g. local device image), keep thumbnail first.
  assert.deepEqual(
    compareProductFallbackSrcs(
      {
        thumbnail: 'https://cdn.example.com/store-thumb.jpg',
        images: ['https://cdn.example.com/store-alt.jpg'],
      } as unknown as Pick<MasterProduct, 'thumbnail' | 'images'>,
      '/img/devices/apple-iphone-16-128gb.jpg'
    ),
    [
      'https://cdn.example.com/store-thumb.jpg',
      'https://cdn.example.com/store-alt.jpg',
    ]
  );

  // Empty or primary-only images return undefined so fallbackSrcs is omitted.
  assert.equal(
    compareProductFallbackSrcs(
      {
        thumbnail: 'https://cdn.example.com/only.jpg',
        images: ['https://cdn.example.com/only.jpg'],
      } as unknown as Pick<MasterProduct, 'thumbnail' | 'images'>,
      'https://cdn.example.com/only.jpg'
    ),
    undefined
  );
  assert.equal(compareProductFallbackSrcs(product, null, 0), undefined);
});

test('CompareStickyHeader passes fallbackSrcs to ProductImage when thumbUrl is missing', () => {
  const backupUrl = 'https://cdn.example.com/sticky-backup.jpg';
  const items: CompareStickyHeaderItem[] = [
    {
      id: 'item-1',
      slug: 'demo-phone',
      name: 'Demo Phone',
      href: '/smartphones/demo-phone',
      reviewsHref: '/smartphones/demo-phone#jreviews-section',
      reviewsTitle: 'Read reviews',
      thumbUrl: null,
      fallbackSrcs: [backupUrl],
      categorySlug: 'smartphones',
      priceFormatted: '10.000.000 d',
      userRating: 4.5,
      reviewCount: 12,
      expertRating10: 8.2,
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      {
        locale: 'en',
        messages: enMessages as Record<string, unknown>,
        timeZone: 'Asia/Ho_Chi_Minh',
      },
      React.createElement(CompareStickyHeader, {
        visible: true,
        topOffsetPx: 73,
        categoryLabel: 'Smartphones',
        comparingCountLabel: 'Comparing 1 phone',
        stickyHintLabel: 'Specs',
        ariaLabel: 'Sticky header',
        unratedLabel: 'Unrated',
        removeTitle: 'Remove',
        removeAriaLabel: (name: string) => `Remove ${name}`,
        items,
        onRemove: () => {},
        scrollRef: { current: null },
      })
    )
  );

  assert.match(
    html,
    /<img[^>]+src="https:\/\/cdn\.example\.com\/sticky-backup\.jpg"/
  );
});

test('CompareHubSsrFacade, CompareWorkspace, and CompareStickyHeader forward fallbackSrcs cleanly', () => {
  const facadeSrc = readCompareFile('CompareHubSsrFacade.tsx');
  const workspaceSrc = readCompareFile('CompareWorkspace.tsx');
  const stickySrc = readCompareFile('CompareStickyHeader.tsx');

  for (const [name, src] of [
    ['CompareHubSsrFacade.tsx', facadeSrc],
    ['CompareWorkspace.tsx', workspaceSrc],
    ['CompareStickyHeader.tsx', stickySrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      `${name} must not contain em/en dashes`
    );
  }

  assert.equal(
    (
      facadeSrc.match(
        /fallbackSrcs:\s*cardFallbacks|fallbackSrcs:\s*thumbFallbacks/g
      ) ?? []
    ).length,
    2,
    'CompareHubSsrFacade must forward fallbackSrcs in both mobile cards and desktop headers'
  );
  assert.equal(
    (
      workspaceSrc.match(
        /fallbackSrcs:\s*(?:thumbFallbacks|cardFallbacks|stickyFallbacks)/g
      ) ?? []
    ).length,
    4,
    'CompareWorkspace must forward fallbackSrcs in picker, sticky header items, mobile cards, and desktop headers'
  );
  assert.match(
    stickySrc,
    /fallbackSrcs:\s*item\.fallbackSrcs/,
    'CompareStickyHeader must forward item.fallbackSrcs to ProductImage'
  );
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import PhoneCollapsible from '../PhoneCollapsible';
import {
  parsePlaceOpeningHoursRows,
  sanitizePlaceAmenities,
  type PlaceAmenityItem,
} from '../PlaceDetailsSection';

const here = dirname(fileURLToPath(import.meta.url));
const specsCssPath = join(here, '../SpecsSection.module.css');
const productScssPath = join(here, '../../../app/style/scss/_product.scss');

function createRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Multi-vertical specs redesign (DOS/Rate#3431)', () => {
  it('renders PhoneCollapsible in mode="fade" with fade mask, always-visible toggle, and full SSR HTML', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        PhoneCollapsible,
        {
          mode: 'fade',
          showMoreLabel: 'Show all specs',
          showLessLabel: 'Show fewer specs',
          openOnHash: '#specs-section',
          collapsible: true,
        },
        React.createElement(
          'div',
          { 'data-testid': 'specs-child' },
          'Full specification content for SEO'
        )
      )
    );

    assert.ok(
      html.includes('data-collapsible-mode="fade"'),
      'mode="fade" must tag container with data-collapsible-mode="fade"'
    );
    assert.ok(
      html.includes('is-collapsed'),
      'mode="fade" must start collapsed when collapsible=true'
    );
    assert.ok(
      html.includes('Full specification content for SEO'),
      'mode="fade" must keep all children in SSR HTML for SEO'
    );
    assert.ok(
      html.includes('aria-expanded="false"'),
      'toggle button must expose aria-expanded="false"'
    );
    assert.ok(
      html.includes('aria-controls='),
      'toggle button must expose aria-controls'
    );
    assert.ok(
      html.includes('min-h-[36px]'),
      'toggle button must keep >= 36px touch target height'
    );
    assert.equal(
      html.includes('md:hidden'),
      false,
      'mode="fade" toggle button must stay visible on desktop and mobile (no md:hidden)'
    );

    const nonCollapsibleHtml = renderToStaticMarkup(
      React.createElement(
        PhoneCollapsible,
        {
          mode: 'fade',
          showMoreLabel: 'Show all',
          showLessLabel: 'Show less',
          collapsible: false,
        },
        React.createElement('div', null, 'Short list')
      )
    );
    assert.equal(nonCollapsibleHtml.includes('<button'), false);
    assert.equal(nonCollapsibleHtml.includes('is-collapsed'), false);

    // Default mode="phone" remains backward-compatible.
    const phoneHtml = renderToStaticMarkup(
      React.createElement(
        PhoneCollapsible,
        {
          className: 'custom-grid',
          showMoreLabel: 'More',
          showLessLabel: 'Less',
          collapsible: true,
        },
        React.createElement('div', null, 'Item')
      )
    );
    assert.ok(phoneHtml.includes('rate-phone-collapsible'));
    assert.ok(phoneHtml.includes('md:hidden'));
  });

  it('parses structured opening hours and guards amenities safely', () => {
    const viHours = parsePlaceOpeningHoursRows(
      'Thứ 2: 10:00 - 22:00; Thứ 3: 10:00 - 22:00; Chủ nhật: Đóng cửa',
      'Hàng ngày'
    );
    assert.equal(viHours.length, 3);
    assert.deepEqual(viHours[0], {
      day: 'Thứ 2',
      hours: '10:00 - 22:00',
      isClosed: false,
    });
    assert.deepEqual(viHours[2], {
      day: 'Chủ nhật',
      hours: 'Đóng cửa',
      isClosed: true,
    });

    const osmHours = parsePlaceOpeningHoursRows(
      'Mo-Fr 08:00-22:00; Sa-Su 09:00-23:00',
      'Daily'
    );
    assert.equal(osmHours.length, 2);
    assert.equal(osmHours[0]?.day, 'Mo-Fr');
    assert.equal(osmHours[0]?.hours, '08:00-22:00');

    const plainHours = parsePlaceOpeningHoursRows('07:00 - 22:00', 'Daily');
    assert.deepEqual(plainHours, [
      { day: 'Daily', hours: '07:00 - 22:00', isClosed: false },
    ]);
    assert.deepEqual(
      parsePlaceOpeningHoursRows(123 as unknown as string, 'Daily'),
      []
    );

    assert.deepEqual(sanitizePlaceAmenities(null), []);
    assert.deepEqual(sanitizePlaceAmenities(createRevokedProxy([])), []);
    const sanitized = sanitizePlaceAmenities([
      { key: 'wifi', label: '\uD800\u0000\uDC00Free Wi-Fi', available: true },
      { key: 'wifi', label: 'Duplicate Wi-Fi', available: false },
      { key: 'pets', label: 'Pets allowed', available: false },
      { key: 'bad', label: 'Invalid', available: 'yes' },
      createRevokedProxy({ key: 'x', label: 'y', available: true }),
    ]);
    assert.deepEqual(sanitized, [
      { key: 'wifi', label: 'Free Wi-Fi', available: true },
      { key: 'pets', label: 'Pets allowed', available: false },
    ]);
  });

  it('renders PlaceDetailsSection with Location & Hours outside fade collapse and Amenities inside fade collapse', async () => {
    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    const resolvedPath = require.resolve('../PlaceDetailsSection');
    const cached = require.cache[resolvedPath];
    delete require.cache[resolvedPath];

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'next-intl/server') {
        return {
          getTranslations:
            async () =>
            (key: string, values?: Record<string, string | number>) => {
              if (key === 'amenitiesShowAll') {
                return `Show all ${values?.count ?? 0} amenities`;
              }
              if (key === 'phoneAriaLabel') {
                return `Call ${values?.phone ?? ''}`;
              }
              if (key === 'websiteAriaLabel') {
                return `Visit website ${values?.host ?? ''} (opens in new tab)`;
              }
              const map: Record<string, string> = {
                heading: 'Place details',
                openingHoursLabel: 'Opening hours',
                dailyLabel: 'Daily',
                viewOnMap: 'Directions ↗',
                viewOnMapAriaLabel: 'Open directions on map (opens in new tab)',
                websiteLabel: 'Website',
                amenitiesHeading: 'Amenities & attributes',
                amenitiesShowLess: 'Show fewer amenities',
                amenityAvailable: 'Yes',
                amenityUnavailable: 'No',
                referencePriceLabel: 'Reference price',
              };
              return map[key] ?? key;
            },
        };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            children,
            ...rest
          }: {
            href: string;
            children?: React.ReactNode;
            [key: string]: unknown;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const { default: PlaceDetailsSection } =
        await import('../PlaceDetailsSection');

      const amenities: PlaceAmenityItem[] = [
        { key: 'reservations', label: 'Reservations', available: true },
        { key: 'delivery', label: 'Delivery', available: true },
        { key: 'parking', label: 'Car parking', available: true },
        { key: 'cards', label: 'Card payment', available: true },
        { key: 'outdoor', label: 'Outdoor seating', available: true },
        { key: 'wifi', label: 'Free Wi-Fi', available: true },
        { key: 'pets', label: 'Pets allowed', available: false },
        { key: 'smoking', label: 'Indoor smoking', available: false },
      ];

      const el = await PlaceDetailsSection({
        locale: 'vi',
        categorySlug: 'restaurants',
        placeDetail: {
          master_id: 'place-1',
          place_key: 'place-1',
          branch_group_key: 'group-1',
          geo_lat: 10.775844,
          geo_lng: 106.701756,
          geohash7: 'w3gv555',
          address: '1734 Le Loi, Ben Nghe, District 1, HCMC',
          province_code: 'ho-chi-minh',
          district_code: 'quan-1',
          price_min: 150000,
          price_max: 350000,
          price_tier: '$$',
          price_unit: 'vnd_per_person',
          opening_hours: 'Thứ 2: 10:00 - 22:00; Chủ nhật: Đóng cửa',
          phone: '+84 28 3823 6688',
          website: 'https://example.vn',
          cuisine: 'Vietnamese',
          star_rating: 4.5,
          overture_confidence: 0.95,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
        branches: [],
        amenities,
      });

      assert.ok(el);
      const html = renderToStaticMarkup(el);

      const locIdx = html.indexOf('data-testid="place-location-hours-block"');
      const hoursIdx = html.indexOf('data-testid="place-hours"');
      const amenitiesIdx = html.indexOf(
        'data-testid="place-amenities-section"'
      );
      const fadeIdx = html.indexOf('data-collapsible-mode="fade"');

      assert.ok(locIdx > -1, 'must render Location & Hours block');
      assert.ok(hoursIdx > locIdx, 'must render opening hours table');
      assert.ok(
        amenitiesIdx > hoursIdx,
        'must render amenities section after hours'
      );
      assert.ok(
        fadeIdx > amenitiesIdx,
        'fade-collapse wrapper must appear ONLY inside amenities section, never wrapping Location & Hours'
      );
      assert.ok(
        html.includes('<svg'),
        'must render SVG street-grid map preview'
      );
      assert.ok(
        html.includes('Chủ nhật'),
        'must render non-wrapping day label'
      );
      assert.ok(html.includes('Đóng cửa'), 'must render closed status');
      assert.ok(
        html.includes('✓'),
        'must render emerald checkmark for Yes amenities'
      );
      assert.ok(html.includes('✕'), 'must render muted cross for No amenities');
      assert.ok(
        html.includes('Show all 8 amenities'),
        'must render fade expand button when > 6 amenities'
      );
      // WCAG 2.5.8 touch targets, explicit link aria-labels, and table semantics (#4758)
      assert.equal(
        html.includes('min-h-[32px]'),
        false,
        'Map, Phone, and Website links must not use 32px minimum height'
      );
      assert.ok(
        html.includes('min-h-[44px] sm:min-h-9'),
        'Map, Phone, and Website links must enforce WCAG 2.5.8 44px mobile touch target'
      );
      assert.ok(
        html.includes('aria-label="Open directions on map (opens in new tab)"'),
        'Map link must have explicit aria-label'
      );
      assert.ok(
        html.includes('aria-label="Call +84 28 3823 6688"'),
        'Phone link must have explicit aria-label'
      );
      assert.ok(
        html.includes(
          'aria-label="Visit website example.vn (opens in new tab)"'
        ),
        'Website link must have explicit aria-label'
      );
      assert.ok(
        html.includes('<caption class="sr-only">Opening hours</caption>'),
        'Opening hours table must include sr-only caption'
      );
      assert.ok(
        /<th scope="row"[^>]*>Thứ 2<\/th>/.test(html),
        'Opening hours day cell must be rendered as <th scope="row">'
      );
      assert.ok(
        /<th scope="row"[^>]*>Chủ nhật<\/th>/.test(html),
        'Opening hours Sunday cell must be rendered as <th scope="row">'
      );
    } finally {
      mod._load = origLoad;
      if (cached) {
        require.cache[resolvedPath] = cached;
      } else {
        delete require.cache[resolvedPath];
      }
    }
  });

  it('enforces WCAG contrast, overflow, and non-wrapping CSS rules in SpecsSection.module.css and _product.scss', () => {
    const css = readFileSync(specsCssPath, 'utf8');
    const productScss = readFileSync(productScssPath, 'utf8');
    assert.equal(/[\u2013\u2014]/.test(css), false, 'no em/en-dashes');
    assert.equal(
      css.includes('var(--rate-brand)'),
      false,
      'must use var(--rate-ink-primary) instead of low-contrast var(--rate-brand)'
    );
    assert.ok(css.includes('var(--rate-ink-primary)'));
    assert.ok(css.includes('overflow-wrap: anywhere;'));
    assert.ok(css.includes('min-width: 88px;'));
    assert.ok(css.includes('white-space: nowrap;'));
    assert.equal(
      /\.gs\s+dd\s*\{[^}]*word-break\s*:\s*break-word/s.test(css),
      false,
      '.gs dd must rely only on overflow-wrap: anywhere (keeps real-estate-overflow.spec.ts non-vacuity check valid)'
    );

    assert.ok(productScss.includes('.rate-fc'));
    assert.ok(productScss.includes('.rate-fcb'));
  });
});

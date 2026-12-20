import assert from 'node:assert/strict';
import {
  escapeEmailHtml,
  normalizeOnboardingEmailLocale,
  renderOnboardingEmail,
  sanitizeEmailDisplayName,
  type OnboardingEmailLocale,
} from '../onboarding-template';

const EM_DASH_RE = /[\u2014\u2013]|&mdash;|&ndash;/i;
const TEN_SCALE_RE = /\/\s*10\b|\bout of 10\b|\bthang\s+10\b/i;

const SAMPLE_UNSUB_URL =
  'https://rate.vn/api/v1/rate/email/unsubscribe?token=v1.abc.def&locale=vi';

// 1. Locale normalization
assert.equal(normalizeOnboardingEmailLocale('vi'), 'vi');
assert.equal(normalizeOnboardingEmailLocale('vi-VN'), 'vi');
assert.equal(normalizeOnboardingEmailLocale('en'), 'en');
assert.equal(normalizeOnboardingEmailLocale('en-US'), 'en');
assert.equal(normalizeOnboardingEmailLocale('cs'), 'cs');
assert.equal(normalizeOnboardingEmailLocale('cs-CZ'), 'cs');
assert.equal(normalizeOnboardingEmailLocale('fr'), 'vi');
assert.equal(normalizeOnboardingEmailLocale(''), 'vi');
assert.equal(normalizeOnboardingEmailLocale(null), 'vi');

// 2. Display name sanitization & HTML escaping
assert.equal(sanitizeEmailDisplayName('  Minh   Nguyen  '), 'Minh Nguyen');
assert.equal(sanitizeEmailDisplayName('buyer@example.com'), null);
assert.equal(sanitizeEmailDisplayName(''), null);
assert.equal(sanitizeEmailDisplayName('   '), null);
assert.equal(sanitizeEmailDisplayName(null), null);
assert.equal(
  escapeEmailHtml(`<script>alert("x&'y")</script>`),
  '&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;'
);

// 3. Render all 3 locales: vi, en, cs
const EXPECTED_SUBJECTS: Record<OnboardingEmailLocale, string> = {
  vi: 'Chào mừng bạn đến với Rate.vn - Mua sắm minh bạch, tránh giảm giá ảo',
  en: 'Welcome to Rate.vn - Shop smarter with real price history',
  cs: 'Vítejte na Rate.vn - Nakupujte chytře se skutečnou historií cen',
};

for (const locale of ['vi', 'en', 'cs'] as const) {
  const rendered = renderOnboardingEmail({
    locale,
    displayName: 'Lan Anh',
    unsubscribeUrl: SAMPLE_UNSUB_URL,
  });

  assert.equal(rendered.locale, locale);
  assert.equal(rendered.subject, EXPECTED_SUBJECTS[locale]);
  assert.ok(rendered.html.includes('Lan Anh'));
  assert.ok(rendered.text.includes('Lan Anh'));

  // Zero em-dashes or en-dashes anywhere
  assert.equal(EM_DASH_RE.test(rendered.subject), false);
  assert.equal(EM_DASH_RE.test(rendered.preheader), false);
  assert.equal(EM_DASH_RE.test(rendered.html), false);
  assert.equal(EM_DASH_RE.test(rendered.text), false);

  // Zero /10 scale references (5-star ratings only)
  assert.equal(TEN_SCALE_RE.test(rendered.subject), false);
  assert.equal(TEN_SCALE_RE.test(rendered.preheader), false);
  assert.equal(TEN_SCALE_RE.test(rendered.html), false);
  assert.equal(TEN_SCALE_RE.test(rendered.text), false);

  // Explicit 5-star badge present
  assert.ok(rendered.html.includes('★'));
  assert.ok(rendered.text.includes('★'));

  // Explicit separation from DOS.ID security emails
  assert.ok(rendered.html.includes('hi@rate.vn'));
  assert.ok(rendered.html.includes('no-reply@dos.me'));
  assert.equal(rendered.html.includes('hello@rate.vn'), false);
  assert.ok(rendered.text.includes('hi@rate.vn'));
  assert.ok(rendered.text.includes('no-reply@dos.me'));
  assert.equal(rendered.text.includes('hello@rate.vn'), false);

  // Dark-mode media query present
  assert.ok(rendered.html.includes('prefers-color-scheme: dark'));

  // Unsubscribe link properly included and HTML-escaped
  assert.ok(
    rendered.html.includes(
      'https://rate.vn/api/v1/rate/email/unsubscribe?token=v1.abc.def&amp;locale=vi'
    )
  );
  assert.ok(rendered.text.includes(SAMPLE_UNSUB_URL));
}

// 4. XSS protection: hostile displayName is escaped in HTML and never raw
const xssRendered = renderOnboardingEmail({
  locale: 'en',
  displayName: `<img src=x onerror="alert('xss')">`,
  unsubscribeUrl: SAMPLE_UNSUB_URL,
});
assert.equal(xssRendered.html.includes('<img src=x'), false);
assert.ok(
  xssRendered.html.includes(
    '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;'
  )
);

// 5. Email-like displayName is suppressed (no PII leak into greeting)
const emailNameRendered = renderOnboardingEmail({
  locale: 'vi',
  displayName: 'secret.person@example.com',
  unsubscribeUrl: SAMPLE_UNSUB_URL,
});
assert.equal(
  emailNameRendered.html.includes('secret.person@example.com'),
  false
);
assert.equal(
  emailNameRendered.text.includes('secret.person@example.com'),
  false
);
assert.ok(emailNameRendered.html.includes('Chào bạn,'));

// 6. Unsafe unsubscribeUrl (javascript:) is neutralized
const unsafeUrlRendered = renderOnboardingEmail({
  locale: 'en',
  displayName: 'Alex',
  unsubscribeUrl: 'javascript:alert(1)',
});
assert.equal(unsafeUrlRendered.html.includes('javascript:'), false);
assert.equal(unsafeUrlRendered.text.includes('javascript:'), false);

console.warn('✅ onboarding-template.test.ts passed');

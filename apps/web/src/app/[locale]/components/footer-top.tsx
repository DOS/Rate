import { getLocale, getTranslations } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';

const FOOTER_ICON_SPRITE_URL = '/img/footer-icons.svg?v=1';

type FooterTopIconId =
  'shield-check' | 'arrow-left-right' | 'bell' | 'code-slash';

function FooterTopIcon({ name }: { readonly name: FooterTopIconId }) {
  return (
    <svg
      stroke="currentColor"
      fill="currentColor"
      strokeWidth="0"
      viewBox="0 0 16 16"
      height="1em"
      width="1em"
      aria-hidden="true"
    >
      <use href={`${FOOTER_ICON_SPRITE_URL}#footer-icon-${name}`} />
    </svg>
  );
}

export default async function FooterTop({
  // Without a locale the request locale is used (DOS/Rate#646).
  locale,
}: {
  locale?: string;
}) {
  const tFooter = await getTranslations({
    locale: locale ?? (await getLocale()),
    namespace: 'rate.footer',
  });
  return (
    // Named by its title, so the band is a region landmark of its own after
    // <main>. h2: it follows whatever level the page ended on (DOS/Rate#764).
    <section
      className="rate-footer-cta ft-cta"
      aria-labelledby="rate-footer-cta-title"
    >
      <div className="ft-wrap">
        <div className="ft-cta-grid">
          <div className="ft-cta-main">
            <span className="rate-eyebrow ft-eyebrow">
              {tFooter('bannerBadge')}
            </span>
            <h2 id="rate-footer-cta-title" className="ft-cta-title">
              {tFooter('bannerTitle')}
            </h2>
            <p className="ft-cta-desc">{tFooter('bannerDesc')}</p>
          </div>

          <div className="ft-cta-side">
            <div className="ft-cta-actions">
              <IntentLink
                href="/inspect"
                data-slot="button"
                className="ft-cta-btn ft-cta-btn-p"
              >
                <FooterTopIcon name="shield-check" />
                {tFooter('bannerInspectCta')}
              </IntentLink>
              <IntentLink
                href="/compare"
                data-slot="button"
                className="ft-cta-btn ft-cta-btn-o"
              >
                <FooterTopIcon name="arrow-left-right" />
                {tFooter('bannerCompareCta')}
              </IntentLink>
            </div>
            <div className="ft-cta-links">
              <IntentLink
                href="/watchlist"
                data-slot="link"
                className="ft-cta-lnk"
              >
                <FooterTopIcon name="bell" />
                {tFooter('bannerCta')}
              </IntentLink>
              <IntentLink
                href="/developers"
                data-slot="link"
                className="ft-cta-lnk"
              >
                <FooterTopIcon name="code-slash" />
                {tFooter('bannerApiLink')}
              </IntentLink>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

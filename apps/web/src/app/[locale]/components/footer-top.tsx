import { getLocale, getTranslations } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Button } from '@/components/ui/button';
import {
  BsArrowLeftRight,
  BsBell,
  BsCodeSlash,
  BsShieldCheck,
} from 'react-icons/bs';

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
              <Button variant="primary" wrap asChild className="ft-cta-btn">
                <IntentLink href="/inspect">
                  <BsShieldCheck aria-hidden="true" />
                  {tFooter('bannerInspectCta')}
                </IntentLink>
              </Button>
              <Button variant="outline" wrap asChild className="ft-cta-btn">
                <IntentLink href="/compare">
                  <BsArrowLeftRight aria-hidden="true" />
                  {tFooter('bannerCompareCta')}
                </IntentLink>
              </Button>
            </div>
            <div className="ft-cta-links">
              <IntentLink
                href="/watchlist"
                data-slot="link"
                className="ft-cta-lnk"
              >
                <BsBell aria-hidden="true" />
                {tFooter('bannerCta')}
              </IntentLink>
              <IntentLink
                href="/developers"
                data-slot="link"
                className="ft-cta-lnk"
              >
                <BsCodeSlash aria-hidden="true" />
                {tFooter('bannerApiLink')}
              </IntentLink>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

import { getLocale, getTranslations } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Button } from '@/components/ui/button';
import {
  BsArrowLeftRight,
  BsBell,
  BsCodeSlash,
  BsShieldCheck,
} from 'react-icons/bs';

const FOOTER_CTA_LINK_CLASS =
  'inline-flex min-h-[44px] items-center gap-[6px] text-[15px] font-semibold text-fg-paragraph no-underline transition-colors hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring lg:min-h-0';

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
      className="rate-footer-cta border-t-[1px] border-b-[1px] border-solid border-border-subtle bg-elevated py-[48px]! dark:bg-surface"
      aria-labelledby="rate-footer-cta-title"
    >
      <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
        <div className="grid grid-cols-1 items-center justify-between gap-[24px] lg:grid-cols-12">
          <div className="lg:col-span-7">
            <span className="rate-eyebrow mb-[8px]">
              {tFooter('bannerBadge')}
            </span>
            <h2
              id="rate-footer-cta-title"
              className="mt-[0px]! mb-[8px]! text-[22px]! leading-[1.35]! font-bold! tracking-[-0.02em] text-fg-primary!"
            >
              {tFooter('bannerTitle')}
            </h2>
            <p className="mb-[0px]! text-[15px] leading-[1.6]! text-fg-secondary!">
              {tFooter('bannerDesc')}
            </p>
          </div>

          <div className="lg:col-span-5">
            <div className="flex flex-wrap gap-[8px] lg:justify-end">
              <Button
                variant="primary"
                wrap
                asChild
                className="min-h-[44px] px-[18px] py-[10px] sm:min-h-[40px]"
              >
                <IntentLink href="/inspect">
                  <BsShieldCheck aria-hidden="true" />
                  <span>{tFooter('bannerInspectCta')}</span>
                </IntentLink>
              </Button>
              <Button
                variant="outline"
                wrap
                asChild
                className="min-h-[44px] px-[18px] py-[10px] sm:min-h-[40px]"
              >
                <IntentLink href="/compare">
                  <BsArrowLeftRight aria-hidden="true" />
                  <span>{tFooter('bannerCompareCta')}</span>
                </IntentLink>
              </Button>
            </div>
            <div className="mt-[14px] flex flex-wrap gap-x-[20px] gap-y-[4px] lg:justify-end">
              <IntentLink
                href="/watchlist"
                data-slot="link"
                className={FOOTER_CTA_LINK_CLASS}
              >
                <BsBell aria-hidden="true" className="shrink-0 opacity-80" />
                <span>{tFooter('bannerCta')}</span>
              </IntentLink>
              <IntentLink
                href="/developers"
                data-slot="link"
                className={FOOTER_CTA_LINK_CLASS}
              >
                <BsCodeSlash
                  aria-hidden="true"
                  className="shrink-0 opacity-80"
                />
                <span>{tFooter('bannerApiLink')}</span>
              </IntentLink>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

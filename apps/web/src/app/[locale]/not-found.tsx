import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import PageShell from './components/page-shell';

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

const CATEGORY_LINKS = [
  { href: '/smartphones', key: 'tabSmartphones' },
  { href: '/laptops', key: 'tabLaptops' },
  { href: '/tablets', key: 'tabTablets' },
  { href: '/smartwatches', key: 'tabSmartwatches' },
  { href: '/earbuds', key: 'tabEarbuds' },
] as const;

export default async function NotFound() {
  const t = await getTranslations('errors.notFound');
  const tCat = await getTranslations('leaderboard');

  return (
    <PageShell footerTop={false}>
      <section className="bg-canvas py-[48px]! sm:py-[64px]!">
        <div className="nf-wrap py-[0px]">
          <div className="mx-auto max-w-[860px]">
            <Card>
              <CardContent className="p-[24px] text-center sm:p-[40px] md:p-[48px]">
                <div className="mb-[12px]">
                  <Badge variant="brand" className="px-[12px] py-[4px]">
                    404 - Rate.vn Catalog
                  </Badge>
                </div>
                <h1 className="nf-h1 sm:text-[32px]!">{t('title')}</h1>
                <p className="nf-lead mb-[8px]!">{t('description')}</p>
                <p className="mb-[24px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                  {t('solution')}
                </p>

                <div className="mb-[24px] flex flex-wrap justify-center gap-[8px]">
                  <IntentLink data-slot="link" href="/" className="nf-cta">
                    {t('redirect')}
                  </IntentLink>
                  <IntentLink
                    data-slot="link"
                    href="/compare"
                    className="nf-btn-o"
                  >
                    {t('compareCta')}
                  </IntentLink>
                  <IntentLink
                    data-slot="link"
                    href="/merchants"
                    className="nf-btn-o"
                  >
                    {t('merchantsCta')}
                  </IntentLink>
                </div>

                <nav
                  aria-label={t('searchLabel')}
                  className="nf-nav justify-center pt-[20px]"
                >
                  {CATEGORY_LINKS.map((cat) => (
                    <IntentLink
                      key={cat.href}
                      data-slot="link"
                      href={cat.href}
                      className="nf-chip"
                    >
                      {tCat(cat.key)}
                    </IntentLink>
                  ))}
                </nav>
              </CardContent>
            </Card>
          </div>
        </div>
      </section>
    </PageShell>
  );
}

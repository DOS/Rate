import { getTranslations } from 'next-intl/server';
import { Link } from '@/lib/navigation';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import PageShell from './components/page-shell';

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
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <div className="mx-auto max-w-[860px]">
            <Card>
              <CardContent className="p-[24px] text-center sm:p-[40px] md:p-[48px]">
                <div className="mb-[12px]">
                  <Badge variant="brand" className="px-[12px] py-[4px]">
                    404 - Rate.vn Catalog
                  </Badge>
                </div>
                <h1 className="mt-[0px]! mb-[12px]! text-[26px]! leading-[1.2]! font-bold! text-fg-primary! sm:text-[32px]!">
                  {t('title')}
                </h1>
                <p className="mb-[8px]! text-[16px]! leading-[1.6]! text-fg-secondary!">
                  {t('description')}
                </p>
                <p className="mb-[24px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                  {t('solution')}
                </p>

                <div className="mb-[24px] flex flex-wrap justify-center gap-[8px]">
                  <Button variant="primary" wrap asChild>
                    <Link href="/">{t('redirect')}</Link>
                  </Button>
                  <Button variant="outline" wrap asChild>
                    <Link href="/compare">{t('compareCta')}</Link>
                  </Button>
                  <Button variant="outline" wrap asChild>
                    <Link href="/merchants">{t('merchantsCta')}</Link>
                  </Button>
                </div>

                <nav
                  aria-label={t('searchLabel')}
                  className="flex flex-wrap justify-center gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[20px]"
                >
                  {CATEGORY_LINKS.map((cat) => (
                    <Button
                      key={cat.href}
                      variant="outline"
                      size="sm"
                      wrap
                      asChild
                    >
                      <Link href={cat.href}>{tCat(cat.key)}</Link>
                    </Button>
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

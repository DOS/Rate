import { useTranslations } from 'next-intl';
import { HomeSpriteIcon } from './HomeIcon';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export interface HeroSearchSsrFacadeProps {
  readonly initialMode?: 'search' | 'inspect';
}

/**
 * Pure Server Component SSR facade for the closed initial state of
 * `HeroSearchInspector` on `/` (DOS/Rate#4037).
 *
 * Mirrors the exact DOM hierarchy, Tailwind classes, sprite icons, ARIA
 * attributes, and localized copy of `HeroSearchInspector` (Mode 1 closed state)
 * so initial paint ships 0 B of `HeroSearchInspector` and `deal-radar-client`
 * JS with CLS 0.000.
 */
export default function HeroSearchSsrFacade({
  initialMode = 'search',
}: HeroSearchSsrFacadeProps) {
  const t = useTranslations('heroSearch');
  const mode = initialMode === 'inspect' ? 'inspect' : 'search';

  return (
    <div className="relative text-left" data-hero-search-ssr-facade="true">
      {/* Mode Switcher */}
      <div className="mb-[16px] flex flex-wrap justify-center gap-[8px]">
        <Button
          type="button"
          variant={mode === 'search' ? 'primary' : 'outline'}
          size="sm"
          wrap
          aria-pressed={mode === 'search'}
          className="min-h-[44px] sm:min-h-9"
          data-hero-search-facade-mode="search"
        >
          <HomeSpriteIcon name="search" aria-hidden="true" />
          {t('modeSearchBtn')}
        </Button>
        <Button
          type="button"
          variant={mode === 'inspect' ? 'primary' : 'outline'}
          size="sm"
          wrap
          aria-pressed={mode === 'inspect'}
          className="min-h-[44px] sm:min-h-9"
          data-hero-search-facade-mode="inspect"
        >
          <HomeSpriteIcon name="shieldCheck" aria-hidden="true" />
          {t('modeInspectBtn')}
        </Button>
      </div>

      {/* Mode 1: Autocomplete Product & Spec Search (closed initial state) */}
      {mode === 'search' ? (
        <div className="relative">
          <form
            className="search-wrap rounded-[12px] border-[1px] border-solid border-border-strong bg-surface p-[8px] shadow-md"
            data-hero-search-facade-form="true"
          >
            <div className="flex items-center gap-[8px]">
              <div className="hidden shrink-0 items-center pl-[8px] sm:flex">
                <HomeSpriteIcon
                  name="search"
                  aria-hidden="true"
                  className="text-[20px] text-ink-primary"
                />
              </div>
              <div className="min-w-0 flex-1">
                <Input
                  type="text"
                  defaultValue=""
                  role="combobox"
                  aria-autocomplete="list"
                  aria-haspopup="grid"
                  aria-expanded={false}
                  className="font-medium placeholder:text-fg-muted!"
                  placeholder={t('searchPlaceholder')}
                  data-short-placeholder={t('searchPlaceholderShort')}
                  data-hero-search-facade-input="true"
                  aria-label={t('searchAriaLabel')}
                  autoComplete="off"
                />
              </div>
              <div className="shrink-0">
                <Button
                  type="submit"
                  variant="primary"
                  size="default"
                  className="min-h-[44px] sm:min-h-10"
                  data-hero-search-facade-submit="true"
                >
                  {t('searchSubmitBtn')}
                </Button>
              </div>
            </div>
          </form>
        </div>
      ) : (
        <div aria-busy="true">
          <div className="search-wrap min-h-[62px] rounded-[12px] border-[1px] border-solid border-ink-danger bg-surface p-[8px] shadow-md" />
          <div className="mt-[8px] min-h-[36px]" />
        </div>
      )}
    </div>
  );
}

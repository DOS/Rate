import { Skeleton } from '@/components/ui/skeleton';

const FILTER_GROUPS = [0, 1, 2, 3] as const;
const CATALOG_CARDS = [0, 1, 2, 3, 4, 5] as const;
const PODIUM_SLOTS = [0, 1, 2] as const;
const RANKED_ROWS = [0, 1, 2, 3, 4, 5] as const;
const FILTER_PILLS = [0, 1, 2, 3, 4, 5] as const;
const DIRECTORY_CARDS = [0, 1, 2, 3, 4, 5] as const;

export function CatalogRouteSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading"
      data-slot="catalog-route-skeleton"
      className="min-h-screen bg-canvas pb-[48px]"
    >
      {/* Header banner */}
      <div className="border-b-[1px] border-solid border-border-subtle bg-surface pt-[3.5rem] pb-[4.5rem]">
        <div className="rate-catalog-wide">
          <div className="mt-[8px] flex flex-col gap-[12px]">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-9 w-64 sm:w-96" />
            <Skeleton className="h-5 w-full max-w-[640px]" />
          </div>
        </div>
      </div>

      {/* Top search toolbar */}
      <div className="relative -mt-[16px] flex flex-col">
        <div className="rate-catalog-wide">
          <div className="rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[12px] shadow-xs">
            <div className="grid grid-cols-1 items-center gap-[8px] lg:grid-cols-12">
              <div className="lg:col-span-5">
                <Skeleton className="h-10 w-full" />
              </div>
              <div className="lg:col-span-4">
                <Skeleton className="h-10 w-full" />
              </div>
              <div className="lg:col-span-3">
                <Skeleton className="h-10 w-full" />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 2-column desktop sidebar + product card grid */}
      <section className="rate-catalog-section">
        <div className="rate-catalog-wide">
          <div className="rate-catalog-layout">
            <aside className="rate-catalog-sidebar">
              <div className="flex flex-col gap-[20px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[16px]">
                {FILTER_GROUPS.map((group) => (
                  <div key={group} className="flex flex-col gap-[10px]">
                    <Skeleton className="h-4 w-28" />
                    <div className="flex flex-col gap-[8px]">
                      <Skeleton className="h-7 w-full" />
                      <Skeleton className="h-7 w-5/6" />
                      <Skeleton className="h-7 w-2/3" />
                    </div>
                  </div>
                ))}
              </div>
            </aside>

            <div className="rate-catalog-results">
              {/* Results toolbar */}
              <div className="mb-[24px] flex flex-col gap-[12px] md:flex-row md:items-center md:justify-between">
                <Skeleton className="h-6 w-52" />
                <div className="flex items-center gap-[8px]">
                  <Skeleton className="h-9 w-28" />
                  <Skeleton className="h-9 w-40" />
                </div>
              </div>

              {/* Product card grid */}
              <div className="grid grid-cols-1 gap-[16px] sm:grid-cols-2 xl:grid-cols-3">
                {CATALOG_CARDS.map((card) => (
                  <div
                    key={card}
                    className="flex flex-col gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[16px]"
                  >
                    <Skeleton className="h-[180px] w-full" />
                    <Skeleton className="h-5 w-4/5" />
                    <Skeleton className="h-4 w-3/5" />
                    <div className="flex items-center justify-between gap-[8px] pt-[4px]">
                      <Skeleton className="h-5 w-24" />
                      <Skeleton className="h-5 w-16" />
                    </div>
                    <div className="mt-auto flex items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[12px]">
                      <Skeleton className="h-6 w-28" />
                      <Skeleton className="h-9 w-24" />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

export function LeaderboardRouteSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading"
      data-slot="leaderboard-route-skeleton"
      className="min-h-screen bg-canvas pb-[48px]"
    >
      {/* Header banner */}
      <section className="border-b-[1px] border-solid border-border-subtle bg-surface py-[48px]">
        <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
          <Skeleton className="mb-[12px] h-4 w-36" />
          <div className="grid grid-cols-1 items-center gap-[24px] lg:grid-cols-12">
            <div className="flex flex-col gap-[10px] lg:col-span-8">
              <Skeleton className="h-6 w-44" />
              <Skeleton className="h-10 w-72 sm:w-[440px]" />
              <Skeleton className="h-5 w-full max-w-[680px]" />
            </div>
            <div className="lg:col-span-4">
              <div className="flex flex-col gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-canvas p-[16px]">
                <div className="grid grid-cols-3 gap-[8px]">
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                </div>
                <div className="flex items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[10px]">
                  <Skeleton className="h-6 w-28" />
                  <Skeleton className="h-8 w-24" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Main leaderboard content */}
      <section className="mx-auto mt-[24px] w-full max-w-[1320px] px-[12px] sm:px-[16px]">
        {/* Filter bar */}
        <div className="mb-[24px] flex flex-wrap items-center gap-[8px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
          {FILTER_PILLS.map((pill) => (
            <Skeleton key={pill} className="h-9 w-24 sm:w-28" />
          ))}
        </div>

        {/* Top-3 podium cards */}
        <div className="mb-[24px] grid grid-cols-1 gap-[16px] md:grid-cols-3">
          {PODIUM_SLOTS.map((slot) => (
            <div
              key={slot}
              className="flex flex-col gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[16px]"
            >
              <div className="flex items-center justify-between gap-[8px]">
                <Skeleton className="h-6 w-16" />
                <Skeleton className="h-6 w-20" />
              </div>
              <Skeleton className="h-[140px] w-full" />
              <Skeleton className="h-5 w-4/5" />
              <Skeleton className="h-4 w-3/5" />
              <div className="mt-auto flex items-center justify-between gap-[8px] pt-[8px]">
                <Skeleton className="h-6 w-24" />
                <Skeleton className="h-8 w-24" />
              </div>
            </div>
          ))}
        </div>

        {/* Ranked rows */}
        <div className="flex flex-col gap-[12px]">
          {RANKED_ROWS.map((row) => (
            <div
              key={row}
              className="flex flex-col gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[16px] sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex items-center gap-[12px]">
                <Skeleton className="h-8 w-8 shrink-0" />
                <Skeleton className="h-14 w-14 shrink-0" />
                <div className="flex flex-col gap-[8px]">
                  <Skeleton className="h-5 w-48 sm:w-64" />
                  <Skeleton className="h-4 w-36 sm:w-48" />
                </div>
              </div>
              <div className="flex items-center gap-[12px] sm:justify-end">
                <Skeleton className="h-5 w-24" />
                <Skeleton className="h-6 w-28" />
                <Skeleton className="h-9 w-24" />
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

export function DirectoryRouteSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading"
      data-slot="directory-route-skeleton"
      className="min-h-screen bg-canvas py-[24px] md:py-[36px]"
    >
      <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
        {/* Header card */}
        <div className="mb-[20px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[20px]">
          <div className="flex flex-wrap items-center justify-between gap-[16px]">
            <div className="flex w-full max-w-[740px] flex-col gap-[10px]">
              <Skeleton className="h-4 w-36" />
              <Skeleton className="h-8 w-64 sm:w-96" />
              <Skeleton className="h-4 w-full max-w-[560px]" />
            </div>
            <div className="flex flex-wrap gap-[8px]">
              <Skeleton className="h-9 w-28" />
              <Skeleton className="h-9 w-28" />
            </div>
          </div>
        </div>

        {/* Filter bar */}
        <div className="mb-[24px] flex flex-wrap items-center justify-between gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
          <div className="flex flex-1 flex-wrap items-center gap-[8px]">
            <Skeleton className="h-10 w-full sm:w-64" />
            <Skeleton className="h-9 w-24" />
            <Skeleton className="h-9 w-24" />
            <Skeleton className="h-9 w-24" />
          </div>
          <Skeleton className="h-10 w-40" />
        </div>

        {/* Responsive card grid */}
        <div className="grid grid-cols-1 gap-[16px] sm:grid-cols-2 lg:grid-cols-3">
          {DIRECTORY_CARDS.map((card) => (
            <div
              key={card}
              className="flex flex-col gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[16px]"
            >
              <div className="flex items-center gap-[12px]">
                <Skeleton className="h-12 w-12 shrink-0" />
                <div className="flex flex-1 flex-col gap-[8px]">
                  <Skeleton className="h-5 w-4/5" />
                  <Skeleton className="h-4 w-1/2" />
                </div>
              </div>
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-5/6" />
              <div className="flex flex-wrap gap-[8px] pt-[4px]">
                <Skeleton className="h-6 w-20" />
                <Skeleton className="h-6 w-24" />
              </div>
              <div className="mt-auto flex items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[12px]">
                <Skeleton className="h-5 w-24" />
                <Skeleton className="h-9 w-24" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

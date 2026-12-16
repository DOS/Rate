import * as React from 'react';

import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';

function NavTabs({ className, ...props }: React.ComponentProps<'nav'>) {
  return (
    <nav
      data-slot="nav-tabs"
      className={cn(
        scrollStyles.scrollFadeX,
        'inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[4px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        className
      )}
      {...props}
    />
  );
}

function NavTabLink({
  className,
  children,
  ...props
}: React.ComponentProps<'a'>) {
  return (
    <a
      data-slot="nav-tab"
      className={cn(
        'inline-flex h-9 shrink-0 items-center justify-center rounded-[6px] px-3.5 text-[13px] leading-none font-semibold whitespace-nowrap text-fg-primary no-underline transition-colors hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        className
      )}
      {...props}
    >
      {children}
    </a>
  );
}

function TabsList({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      role="tablist"
      data-slot="tabs-list"
      className={cn(
        scrollStyles.scrollFadeX,
        'inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[4px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        className
      )}
      {...props}
    />
  );
}

type TabsTriggerProps = React.ComponentProps<'button'> & {
  readonly active?: boolean;
};

function TabsTrigger({
  active = false,
  className,
  type = 'button',
  ref,
  children,
  ...props
}: TabsTriggerProps) {
  return (
    <button
      ref={ref}
      role="tab"
      type={type}
      data-slot="tabs-trigger"
      data-state={active ? 'active' : 'inactive'}
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      className={cn(
        'inline-flex h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[6px] px-3.5 text-[13px] leading-none font-semibold whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        active
          ? 'bg-brand text-brand-fg'
          : 'bg-[transparent] text-fg-primary hover:bg-elevated hover:text-fg-primary',
        className
      )}
      {...props}
    >
      {children}
    </button>
  );
}

type TabsContentProps = React.ComponentProps<'div'> & {
  readonly active?: boolean;
};

function TabsContent({ active = true, className, ...props }: TabsContentProps) {
  if (!active) return null;
  return (
    <div
      role="tabpanel"
      data-slot="tabs-content"
      className={cn('min-w-0', className)}
      {...props}
    />
  );
}

export { NavTabs, NavTabLink, TabsList, TabsTrigger, TabsContent };

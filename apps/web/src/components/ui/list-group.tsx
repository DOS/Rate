import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

const listGroupVariants = cva('m-[0px]! flex flex-col p-[0px]!', {
  variants: {
    flush: {
      true: 'rounded-none',
      false:
        'overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle',
    },
  },
  defaultVariants: {
    flush: true,
  },
});

export type ListGroupProps = React.ComponentProps<'div'> &
  VariantProps<typeof listGroupVariants>;

function ListGroup({ className, flush, ...props }: ListGroupProps) {
  return (
    <div
      data-slot="list-group"
      className={cn(listGroupVariants({ flush }), className)}
      {...props}
    />
  );
}

const listGroupItemVariants = cva(
  'flex min-h-[44px] w-full items-center justify-between text-left text-fg-primary transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px]! focus-visible:outline-focus-ring',
  {
    variants: {
      tone: {
        default: 'bg-surface hover:bg-elevated focus-visible:bg-elevated',
        active: 'bg-brand-bg hover:bg-brand-bg focus-visible:bg-brand-bg',
        muted: 'bg-elevated opacity-75',
      },
      density: {
        comfortable: 'gap-3 px-3 py-2',
        compact: 'gap-2 rounded-[var(--rate-radius-btn)] px-2 py-2',
      },
      divider: {
        true: 'border-x-0 border-t-0 border-b-[1px] border-solid border-border-subtle last:border-b-0',
        false: 'border-0',
      },
      interactive: {
        true: 'cursor-pointer disabled:pointer-events-none disabled:bg-elevated disabled:opacity-75',
        false: '',
      },
    },
    defaultVariants: {
      tone: 'default',
      density: 'comfortable',
      divider: false,
      interactive: true,
    },
  }
);

export type ListGroupItemProps = React.ComponentProps<'div'> &
  VariantProps<typeof listGroupItemVariants> & {
    asChild?: boolean;
  };

function ListGroupItem({
  className,
  tone,
  density,
  divider,
  interactive,
  asChild = false,
  ...props
}: ListGroupItemProps) {
  const Comp = asChild ? Slot : 'div';
  return (
    <Comp
      data-slot="list-group-item"
      className={cn(
        listGroupItemVariants({ tone, density, divider, interactive }),
        className
      )}
      {...props}
    />
  );
}

export { ListGroup, ListGroupItem, listGroupVariants, listGroupItemVariants };

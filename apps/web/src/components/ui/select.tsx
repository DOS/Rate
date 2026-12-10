import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';
import styles from './select.module.css';

const selectVariants = cva(
  'w-full min-w-0 truncate whitespace-nowrap rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface text-fg-primary transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      size: {
        sm: 'h-9 px-[10px] text-[13px]',
        default: 'h-10 px-[12px] text-[14px]',
      },
    },
    defaultVariants: {
      size: 'default',
    },
  }
);

export type SelectProps = Omit<React.ComponentProps<'select'>, 'size'> &
  VariantProps<typeof selectVariants> & {
    size?: 'sm' | 'default';
  };

function Select({ className, size, ...props }: SelectProps) {
  return (
    <select
      data-slot="select"
      className={cn(selectVariants({ size }), styles.select, className)}
      {...props}
    />
  );
}

export { Select, selectVariants };

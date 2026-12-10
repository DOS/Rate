import * as React from 'react';

import { cn } from '@/lib/utils';

export type SkeletonProps = React.ComponentProps<'div'>;

function Skeleton({
  className,
  'aria-hidden': ariaHidden = true,
  ...props
}: SkeletonProps) {
  return (
    <div
      data-slot="skeleton"
      aria-hidden={ariaHidden}
      className={cn(
        'rounded-[var(--rate-radius-btn)] bg-elevated motion-safe:animate-pulse',
        className
      )}
      {...props}
    />
  );
}

export { Skeleton };

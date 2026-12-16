import * as React from 'react';

import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import styles from './table.module.css';

export type TableContainerProps = React.ComponentProps<'div'> & {
  stacked?: boolean;
};

function TableContainer({
  className,
  tabIndex = 0,
  role = 'region',
  stacked = false,
  ...props
}: TableContainerProps) {
  return (
    <div
      data-slot="table-container"
      tabIndex={tabIndex}
      role={role}
      className={cn(
        styles.container,
        !stacked && scrollStyles.scrollFadeX,
        stacked && styles.stacked,
        className
      )}
      {...props}
    />
  );
}

function Table({ className, ...props }: React.ComponentProps<'table'>) {
  return (
    <table
      data-slot="table"
      className={cn(styles.table, className)}
      {...props}
    />
  );
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<'caption'>) {
  return (
    <caption
      data-slot="table-caption"
      className={cn(styles.caption, className)}
      {...props}
    />
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<'thead'>) {
  return (
    <thead
      data-slot="table-header"
      className={cn(styles.header, className)}
      {...props}
    />
  );
}

function TableBody({ className, ...props }: React.ComponentProps<'tbody'>) {
  return (
    <tbody
      data-slot="table-body"
      className={cn(styles.body, className)}
      {...props}
    />
  );
}

function TableRow({ className, ...props }: React.ComponentProps<'tr'>) {
  return (
    <tr
      data-slot="table-row"
      className={cn(styles.row, className)}
      {...props}
    />
  );
}

function TableHead({
  className,
  scope = 'col',
  ...props
}: React.ComponentProps<'th'>) {
  return (
    <th
      data-slot="table-head"
      scope={scope}
      className={cn(styles.head, className)}
      {...props}
    />
  );
}

function TableCell({ className, ...props }: React.ComponentProps<'td'>) {
  return (
    <td
      data-slot="table-cell"
      className={cn(styles.cell, className)}
      {...props}
    />
  );
}

function TableRowHead({
  className,
  scope = 'row',
  ...props
}: React.ComponentProps<'th'>) {
  return (
    <th
      data-slot="table-row-head"
      scope={scope}
      className={cn(styles.rowHead, className)}
      {...props}
    />
  );
}

export {
  TableContainer,
  Table,
  TableCaption,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  TableRowHead,
};

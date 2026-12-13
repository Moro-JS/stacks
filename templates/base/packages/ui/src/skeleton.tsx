import type { ComponentProps } from 'react';
import { cn } from './cn';

/** A placeholder block for content that is still loading. Size it with classes. */
export function Skeleton({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      aria-hidden="true"
      className={cn('animate-[stack-pulse_1.6s_ease-in-out_infinite] rounded-md bg-muted', className)}
      {...props}
    />
  );
}

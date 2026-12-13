import type { ComponentProps } from 'react';
import { cn } from './cn';

export const fieldClass =
  'w-full rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-xs ' +
  'placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50 ' +
  'aria-invalid:border-destructive';

export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return <input type={type} className={cn(fieldClass, 'h-9 py-1', className)} {...props} />;
}

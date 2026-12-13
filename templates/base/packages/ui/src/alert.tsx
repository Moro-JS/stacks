import type { ComponentProps, ReactNode } from 'react';
import { cn } from './cn';

export type AlertVariant = 'info' | 'success' | 'warning' | 'destructive';

const variants: Record<AlertVariant, string> = {
  info: 'border-border bg-muted/60 text-foreground',
  success: 'border-success/40 bg-success/10 text-foreground',
  warning: 'border-warning/40 bg-warning/10 text-foreground',
  destructive: 'border-destructive/40 bg-destructive/10 text-foreground',
};

export function Alert({
  variant = 'info',
  title,
  className,
  children,
  ...props
}: Omit<ComponentProps<'div'>, 'title'> & { variant?: AlertVariant; title?: ReactNode }) {
  return (
    <div
      role={variant === 'destructive' || variant === 'warning' ? 'alert' : 'status'}
      className={cn('rounded-lg border px-4 py-3 text-sm', variants[variant], className)}
      {...props}
    >
      {title ? <p className="mb-1 font-medium">{title}</p> : null}
      {children ? <div className="text-muted-foreground">{children}</div> : null}
    </div>
  );
}

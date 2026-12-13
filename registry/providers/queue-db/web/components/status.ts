import type { BadgeVariant } from '@stack/ui';

export const statusVariant = (status: string): BadgeVariant =>
  status === 'failed'
    ? 'destructive'
    : status === 'done'
      ? 'success'
      : status === 'active'
        ? 'default'
        : 'secondary';

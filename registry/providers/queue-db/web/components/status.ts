import type { StatusTone } from '@stack/ui/components/status-badge';

export const statusTone = (status: string): StatusTone =>
  status === 'failed'
    ? 'destructive'
    : status === 'done'
      ? 'success'
      : status === 'active'
        ? 'info'
        : 'neutral';

'use client';
import { usePermission, useT } from '@morojs/stacks/web/react';
import { Badge } from '@stack/ui/components/badge';

// A client component: it reads text and permissions through the provider.
export default function HeaderBadge() {
  const t = useT();
  const isAdmin = usePermission('demo:admin');
  return (
    <Badge variant="secondary" className="tracking-tighter">
      {t('demo.header.badge')}
      {isAdmin ? ` ${t('demo.header.admin')}` : ''}
    </Badge>
  );
}

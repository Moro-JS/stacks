'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { chooseOrg } from '../lib/org-cookie';

export function SwitchOrgButton({ id, name }: { id: string; name: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      aria-label={t('tenancy.orgs.switch', { name })}
      onClick={() => {
        chooseOrg(id);
        start(() => router.refresh());
      }}
    >
      {t('tenancy.orgs.switchLabel')}
    </Button>
  );
}

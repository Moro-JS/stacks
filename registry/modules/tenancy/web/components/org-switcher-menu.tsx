'use client';
import { useT } from '@morojs/stacks/web/react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@stack/ui/components/dropdown-menu';
import { Icon } from '@stack/ui/components/icon';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { chooseOrg } from '../lib/org-cookie';

export interface SwitcherOrg {
  id: string;
  name: string;
  role: 'owner' | 'admin' | 'member';
  personal: boolean;
}

export function OrgSwitcherMenu({ orgs, currentId }: { orgs: SwitcherOrg[]; currentId: string }) {
  const t = useT();
  const router = useRouter();
  const current = orgs.find(o => o.id === currentId);
  if (!current) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t('tenancy.switcher.label', { name: current.name })}
        className="flex h-8 max-w-64 items-center gap-2 rounded-lg border bg-background px-2.5 text-sm outline-none hover:bg-accent focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30 dark:hover:bg-input/50"
      >
        <Icon name="building" className="shrink-0 opacity-70" />
        <span className="truncate font-medium">{current.name}</span>
        <Icon name="chevron-down" className="shrink-0 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('tenancy.switcher.heading')}</DropdownMenuLabel>
        </DropdownMenuGroup>
        {orgs.map(org => (
          <DropdownMenuItem
            key={org.id}
            onClick={() => {
              if (org.id === currentId) return;
              chooseOrg(org.id);
              router.refresh();
            }}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{org.name}</span>
              <span className="text-xs text-muted-foreground">
                {t(`tenancy.role.${org.role}`)}
                {org.personal ? ` · ${t('tenancy.personal')}` : ''}
              </span>
            </span>
            {org.id === currentId ? (
              <>
                <Icon name="check" className="shrink-0" />
                <span className="sr-only">{t('tenancy.current')}</span>
              </>
            ) : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem render={<Link href="/orgs" />}>
          {t('tenancy.switcher.manage')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

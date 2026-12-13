'use client';
import { useT } from '@morojs/stacks/web/react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Icon,
} from '@stack/ui';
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
        className="flex h-9 max-w-64 items-center gap-2 rounded-md border bg-background px-2.5 text-sm hover:bg-accent"
      >
        <Icon name="building" className="shrink-0 opacity-70" />
        <span className="truncate font-medium">{current.name}</span>
        <Icon name="chevron-down" className="shrink-0 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-64">
        <DropdownMenuLabel>{t('tenancy.switcher.heading')}</DropdownMenuLabel>
        {orgs.map(org => (
          <DropdownMenuItem
            key={org.id}
            onSelect={() => {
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
        <DropdownMenuItem asChild>
          <Link href="/orgs">{t('tenancy.switcher.manage')}</Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

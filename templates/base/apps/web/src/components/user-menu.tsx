import { Slot, getSession, getShell, getT } from '@morojs/stacks/web/react';
import { buttonVariants } from '@stack/ui/components/button';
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
import { UserAvatar } from '@stack/ui/components/user-avatar';
import Link from 'next/link';
import { ColorSchemeMenu } from './color-scheme-menu';

export async function UserMenu() {
  const [t, session] = [await getT(), await getSession()];
  const user = session.user;
  if (!user) {
    const signIn = getShell().signInPath();
    return signIn ? (
      <Link href={signIn} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
        {t('shell.user.signIn')}
      </Link>
    ) : null;
  }
  const label = user.name || user.email;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t('shell.user.menu')}
        className="flex items-center gap-2 rounded-full p-0.5 outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <UserAvatar name={label} size="sm" />
        <Icon name="chevron-down" className="mr-1.5 hidden opacity-60 sm:block" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="w-auto min-w-48">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="text-sm font-medium text-foreground">
            <span className="block max-w-56 truncate">{label}</span>
            {user.name ? (
              <span className="block max-w-56 truncate text-xs font-normal text-muted-foreground">
                {user.email}
              </span>
            ) : null}
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem render={<Link href="/settings" />}>
          <Icon name="settings" />
          {t('shell.nav.settings')}
        </DropdownMenuItem>
        <Slot name="shell.user-menu" />
        <ColorSchemeMenu
          label={t('shell.scheme.label')}
          names={{
            system: t('shell.scheme.system'),
            light: t('shell.scheme.light'),
            dark: t('shell.scheme.dark'),
          }}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

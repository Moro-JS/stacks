import { Slot, getSession, getShell, getT } from '@morojs/stacks/web/react';
import {
  Avatar,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Icon,
  buttonVariants,
} from '@stack/ui';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { SCHEME_COOKIE, parseScheme } from '../color-scheme';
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
        className="flex items-center gap-2 rounded-full p-0.5 hover:bg-accent"
      >
        <Avatar name={label} size="sm" />
        <Icon name="chevron-down" className="mr-1.5 hidden opacity-60 sm:block" />
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuLabel>
          <span className="block max-w-56 truncate">{label}</span>
          {user.name ? (
            <span className="block max-w-56 truncate text-xs font-normal text-muted-foreground">
              {user.email}
            </span>
          ) : null}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/settings">
            <Icon name="settings" />
            {t('shell.nav.settings')}
          </Link>
        </DropdownMenuItem>
        <Slot name="shell.user-menu" />
        <ColorSchemeMenu
          initial={parseScheme((await cookies()).get(SCHEME_COOKIE)?.value)}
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

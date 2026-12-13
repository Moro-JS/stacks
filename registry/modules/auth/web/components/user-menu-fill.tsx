'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useT } from '@morojs/stacks/web/react';
import { DropdownMenuItem } from '@stack/ui/components/dropdown-menu';
import { Icon } from '@stack/ui/components/icon';
import { signOut } from '../lib/client';

/** Adds the account link and Sign out to the shell's user menu. */
export default function UserMenuFill() {
  const t = useT();
  const router = useRouter();
  return (
    <>
      <DropdownMenuItem render={<Link href="/settings/account" />}>
        <Icon name="user" />
        {t('auth.menu.account')}
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={async () => {
          await signOut();
          router.push('/login');
          // The session is read on the server: render the page again so nothing of it is kept.
          router.refresh();
        }}
      >
        <Icon name="logout" />
        {t('auth.menu.signOut')}
      </DropdownMenuItem>
    </>
  );
}

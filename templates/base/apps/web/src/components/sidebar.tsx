import { Slot, getSession, getShell, getT } from '@morojs/stacks/web/react';
import Link from 'next/link';
import { NavLink } from './nav-link';

/** Brand, navigation and the footer slot; rendered once for the desktop sidebar, once for the drawer. */
export async function Sidebar() {
  const [t, session] = [await getT(), await getSession()];
  const items = getShell().nav(session);
  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-4">
      <Link
        href="/"
        className="flex h-9 items-center rounded-md px-2.5 text-base font-semibold tracking-tight"
      >
        {'{{name}}'}
      </Link>
      <nav aria-label={t('shell.nav.label')} className="flex flex-1 flex-col gap-1 overflow-y-auto">
        <NavLink href="/" icon="dashboard">
          {t('shell.nav.dashboard')}
        </NavLink>
        {items.map(item => (
          <NavLink key={`${item.module}/${item.id}`} href={item.href} icon={item.icon}>
            {t(item.label)}
          </NavLink>
        ))}
        <NavLink href="/settings" icon="settings">
          {t('shell.nav.settings')}
        </NavLink>
      </nav>
      <div className="empty:hidden">
        <Slot name="shell.sidebar-footer" />
      </div>
    </div>
  );
}

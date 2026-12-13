import { createServerClient } from '@morojs/client/http';
import { getSession, serverClientOptions } from '@morojs/stacks/web/react';
import { contract } from '@modules/tenancy-contract';
import { OrgSwitcherMenu } from './org-switcher-menu';

/** Fills `shell.header`: the organisation the caller is working in, and the way to change it. */
export default async function OrgSwitcher() {
  const session = await getSession();
  if (!session.user || !session.org) return null;
  try {
    const api = createServerClient({ tenancy: contract }, await serverClientOptions());
    const orgs = await api.tenancy.listOrgs();
    const current = orgs.find(o => o.id === session.org?.id);
    // The header must never take the page down with it.
    if (!current) return null;
    return (
      <OrgSwitcherMenu
        currentId={current.id}
        orgs={orgs.map(o => ({ id: o.id, name: o.name, role: o.role, personal: o.personal }))}
      />
    );
  } catch {
    return null;
  }
}

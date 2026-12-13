import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'tenancy',
  nav: [{ id: 'orgs', label: 'tenancy.nav.orgs', href: '/orgs', icon: 'building', order: 20 }],
  settings: [
    {
      id: 'organisation',
      label: 'tenancy.settings.organisation',
      href: '/settings/organisation',
      scope: 'org',
      permission: 'org:manage',
      order: 10,
    },
    {
      id: 'members',
      label: 'tenancy.settings.members',
      href: '/settings/members',
      scope: 'org',
      permission: 'org:read',
      order: 20,
    },
    {
      id: 'invites',
      label: 'tenancy.settings.invites',
      href: '/settings/invites',
      scope: 'org',
      permission: 'org:invite',
      order: 30,
    },
  ],
  fills: [
    {
      slot: 'shell.header',
      id: 'org-switcher',
      component: () => import('./components/org-switcher'),
      order: 10,
    },
  ],
  messages: { en: () => import('./messages/en.json') },
});

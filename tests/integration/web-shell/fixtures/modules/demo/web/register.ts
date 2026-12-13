import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'demo',
  nav: [
    { id: 'items', label: 'demo.nav.items', href: '/items', icon: 'list', order: 20 },
    {
      id: 'admin',
      label: 'demo.nav.admin',
      href: '/admin',
      icon: 'shield',
      order: 30,
      permission: 'demo:admin',
    },
  ],
  settings: [
    {
      id: 'preferences',
      label: 'demo.settings.preferences',
      href: '/settings/demo',
      scope: 'user',
    },
    // Listed under Personal here, because the fixture's session has no organisation.
    { id: 'plan', label: 'demo.settings.plan', href: '/settings/plan', scope: 'auto', order: 50 },
  ],
  fills: [
    {
      slot: 'dashboard.cards',
      id: 'summary',
      component: () => import('./components/summary-card'),
    },
    { slot: 'shell.header', id: 'badge', component: () => import('./components/header-badge') },
  ],
  messages: { en: () => import('./messages/en.json') },
});

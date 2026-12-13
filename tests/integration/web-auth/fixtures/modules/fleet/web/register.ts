import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'fleet',
  nav: [
    {
      id: 'fleet',
      label: 'fleet.nav.fleet',
      href: '/fleet',
      icon: 'settings',
      permission: 'fleet:read',
    },
  ],
  messages: { en: () => import('./messages/en.json') },
});

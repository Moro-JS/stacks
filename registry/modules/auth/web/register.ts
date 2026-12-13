import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'auth',
  signInPath: '/login',
  settings: [
    {
      id: 'account',
      label: 'auth.settings.account',
      href: '/settings/account',
      scope: 'user',
      order: 10,
    },
  ],
  fills: [
    {
      slot: 'shell.user-menu',
      id: 'account',
      component: () => import('./components/user-menu-fill'),
      order: 10,
    },
  ],
  messages: { en: () => import('./messages/en.json') },
});

import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'uploads',
  nav: [
    {
      id: 'files',
      label: 'uploads.nav.files',
      href: '/files',
      icon: 'file',
      order: 40,
      permission: 'file:read',
    },
  ],
  messages: { en: () => import('./messages/en.json') },
});

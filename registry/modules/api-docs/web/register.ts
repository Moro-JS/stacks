import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'api-docs',
  nav: [
    { id: 'api-docs', label: 'api-docs.nav.title', href: '/api-docs', icon: 'list', order: 90 },
  ],
  messages: { en: () => import('./messages/en.json') },
});

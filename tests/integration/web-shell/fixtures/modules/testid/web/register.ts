import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'testid',
  signInPath: '/welcome-signin',
  // Fills a slot the demo module defines, to show one module extending another's page.
  fills: [
    {
      slot: 'demo.items-footer',
      id: 'note',
      component: () => import('./components/footer-note'),
    },
  ],
  messages: { en: () => import('./messages/en.json') },
});

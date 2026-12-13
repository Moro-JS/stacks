import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'testid',
  signInPath: '/welcome-signin',
  messages: { en: () => import('./messages/en.json') },
});

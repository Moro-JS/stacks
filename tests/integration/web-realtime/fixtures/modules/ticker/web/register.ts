import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'ticker',
  messages: { en: () => import('./messages/en.json') },
});

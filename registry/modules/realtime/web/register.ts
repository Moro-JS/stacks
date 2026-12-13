import { defineWebModule } from '@morojs/stacks/web';

// No navigation or pages: the module's web side is the hooks other modules' pages import from
// '@modules/realtime-web/hooks'.
export default defineWebModule({
  name: 'realtime',
  messages: { en: () => import('./messages/en.json') },
});

import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'queue-db',
  settings: [
    {
      id: 'jobs',
      label: 'queue-db.settings.jobs',
      href: '/settings/jobs',
      scope: 'user',
      permission: 'jobs:read',
    },
  ],
  messages: { en: () => import('./messages/en.json') },
});

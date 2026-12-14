import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'billing',
  // Billing belongs to the organization when tenancy is installed and to the user otherwise.
  settings: [
    {
      id: 'billing',
      label: 'billing.settings.label',
      href: '/settings/billing',
      scope: 'auto',
      order: 50,
      permission: 'billing:read',
    },
  ],
  fills: [
    {
      slot: 'dashboard.cards',
      id: 'plan',
      component: () => import('./components/dashboard-card'),
      order: 50,
      permission: 'billing:read',
    },
  ],
  messages: { en: () => import('./messages/en.json') },
});

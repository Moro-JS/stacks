import { table, t } from '@morojs/stacks/kit';

export const items = table('demo_items', {
  id: t.id(),
  title: t.string(200),
  createdAt: t.createdAt(),
});

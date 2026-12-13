import { table, t } from '@morojs/stacks/kit';

export const entries = table('audit_entries', {
  id: t.id(),
  kind: t.string(32),
  ref: t.string(64),
  createdAt: t.createdAt(),
});

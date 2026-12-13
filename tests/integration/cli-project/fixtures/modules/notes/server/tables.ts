import { table, t } from '@morojs/stacks/kit';

export const notes = table('notes_notes', {
  id: t.id(),
  body: t.string(500),
  createdAt: t.createdAt(),
});

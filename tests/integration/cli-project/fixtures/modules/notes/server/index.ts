import { defineModule, newId } from '@morojs/stacks/kit';
import { desc, insertReturning } from '@stack/db';
import { notes } from '@stack/db/schema/notes';
import manifest from '../module.json' with { type: 'json' };

const bodyOf = (req: { body?: unknown }): string => {
  const body = (req.body as { body?: unknown } | undefined)?.body;
  return (typeof body === 'string' && body !== '' ? body : 'note').slice(0, 500);
};

export default defineModule({
  manifest,
  setup(ctx) {
    const events = ctx.use('events');

    // The row and its event commit together or not at all.
    ctx.route({
      method: 'POST',
      path: '/',
      auth: 'public',
      handler: req =>
        ctx.db.transaction(async tx => {
          const row = await insertReturning(tx, notes, { id: newId(), body: bodyOf(req) });
          await events.emit(tx, 'notes.created', { noteId: row.id });
          return row;
        }),
    });

    ctx.route({
      method: 'GET',
      path: '/',
      auth: 'public',
      handler: () => ctx.db.select().from(notes).orderBy(desc(notes.createdAt)).limit(1000),
    });

    // Fails after the event was emitted, so the rollback must take the event with it.
    ctx.route({
      method: 'POST',
      path: '/fail',
      auth: 'public',
      handler: req =>
        ctx.db.transaction(async tx => {
          const row = await insertReturning(tx, notes, { id: newId(), body: bodyOf(req) });
          await events.emit(tx, 'notes.created', { noteId: row.id });
          throw new Error('rolled back on purpose');
        }),
    });
  },
});

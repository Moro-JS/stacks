import { defineModule, newId } from '@morojs/stacks/kit';
import { desc, insertReturning } from '@stack/db';
import { entries } from '@stack/db/schema/audit';
import manifest from '../module.json' with { type: 'json' };

export default defineModule({
  manifest,
  setup(ctx) {
    ctx.on('notes.created', async event => {
      const { noteId } = event.payload as { noteId: string };
      // The proof sets this so a worker holds claimed jobs long enough to be killed mid-work.
      const delay = Number(process.env.AUDIT_HANDLER_DELAY_MS ?? 0);
      if (delay > 0) await new Promise(r => setTimeout(r, delay));
      await insertReturning(ctx.db, entries, { id: newId(), kind: 'note', ref: noteId });
    });

    // The tick time comes from the job payload, so two workers running one tick write one ref.
    ctx.job('audit.tick', { every: '1s' }, async job => {
      const { tick } = job.payload as { tick: string };
      await insertReturning(ctx.db, entries, { id: newId(), kind: 'tick', ref: tick });
    });

    ctx.route({
      method: 'GET',
      path: '/entries',
      auth: 'public',
      handler: () => ctx.db.select().from(entries).orderBy(desc(entries.createdAt)).limit(5000),
    });
  },
});

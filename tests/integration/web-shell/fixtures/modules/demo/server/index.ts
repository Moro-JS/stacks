import { defineModule } from '@morojs/stacks/kit';
import { asc } from '@stack/db';
import { items } from '@stack/db/schema/demo';
import manifest from '../module.json' with { type: 'json' };
import { contract } from '../contract/index.js';

// The web build must never contain this: it proves server code stays on the server.
const SERVER_ONLY_MARKER = 'demo-server-only-marker-5d1f0c7e9a';

export default defineModule({
  manifest,
  setup(ctx) {
    ctx.routes(contract, {
      listItems: async () => {
        const rows = await ctx.db.select().from(items).orderBy(asc(items.createdAt), asc(items.id));
        return rows.map(r => ({ id: r.id, title: r.title }));
      },
      getPrivate: () => ({ note: 'private note from the api' }),
      getSecret: () => ({ secret: SERVER_ONLY_MARKER }),
    });
  },
});

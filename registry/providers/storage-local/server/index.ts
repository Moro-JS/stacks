import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { DOWNLOAD_PATH, createLocalStorage, isInlineType } from './local-storage.js';

export default defineModule({
  manifest,
  setup(ctx) {
    const secret = ctx.env.STORAGE_LOCAL_SECRET ?? '';
    if (secret.length < 16) {
      throw new Error(`${ctx.module}: STORAGE_LOCAL_SECRET must be at least 16 characters`);
    }
    const storage = createLocalStorage({
      dir: ctx.env.STORAGE_LOCAL_DIR!,
      secret,
      appUrl: ctx.env.APP_URL!,
    });
    ctx.provide('storage', storage.capability);

    if (ctx.process !== 'api') return;
    // `ctx.route` can only answer with the JSON envelope, and a download must be the raw bytes
    // with their own headers, so this one route is mounted on the app directly.
    ctx.app.get(DOWNLOAD_PATH, async (req: any, res: any) => {
      try {
        const query = req.query ?? {};
        const found = await storage.readSigned(query.key, query.expires, query.sig);
        if (!found) {
          res.status(404).json({ success: false, error: 'Not found', code: 'not_found' });
          return;
        }
        const name = String(query.key).split('/').pop()!.replace(/[^\x20-\x7e]|["\\]/g, '_');
        const inline = isInlineType(found.contentType);
        res.setHeader('Content-Type', found.contentType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        // A download never needs to run or load anything. Types shown inline (images, media,
        // PDF) are left without a policy: a sandbox stops the browser's own PDF and media viewers.
        if (!inline) res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${name}"`);
        res.status(200).send(Buffer.from(found.body));
      } catch (error) {
        ctx.log.error(`${ctx.module}: download failed: ${error instanceof Error ? error.message : String(error)}`);
        res.status(500).json({ success: false, error: 'Internal server error', code: 'internal' });
      }
    });
  },
});

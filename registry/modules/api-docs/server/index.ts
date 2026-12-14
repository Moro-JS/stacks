import {
  defineModule,
  toErrorResponse,
  type ContractLike,
  type RouteHandlers,
} from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { contract } from '../contract/index.js';
import { options, READ_PERMISSION } from './options.js';
import { buildOpenApi, type BuiltDocument, type OpenApiSettings } from './openapi.js';

export const DOCUMENT_PATH = '/api/api-docs/openapi.json';

export default defineModule({
  manifest,
  options,
  setup(ctx) {
    const identity = ctx.maybe('identity');
    const explicit = ctx.options.access;
    const access = explicit ?? (ctx.production ? 'signed-in' : 'public');

    if (access !== 'public' && !identity) {
      throw new Error(
        `api-docs: access is "${access}"${explicit ? '' : ' (the default when NODE_ENV is production)'} ` +
          `but no installed module provides "identity", so nobody could be checked. Install a ` +
          `sign-in module (auth), or set modules['api-docs'].access to "public" in stack.config.ts ` +
          `to publish the API description to everyone.`
      );
    }

    const settings: OpenApiSettings = {
      title: ctx.options.title,
      version: ctx.options.version,
      description: ctx.options.description,
      servers: ctx.options.servers,
      exclude: ctx.options.exclude,
      moduleTitles: ctx.options.moduleTitles,
      sessionCookie: ctx.options.sessionCookie,
    };

    // The route table is complete once the stack is up, so the document is built when the first
    // request arrives and kept: it is derived from the code that is running, the same on every
    // replica, and cannot change until the process restarts.
    let built: BuiltDocument | undefined;
    const document = (): BuiltDocument => {
      if (!built) {
        built = buildOpenApi(ctx.describeRoutes(), settings);
        for (const problem of built.problems) {
          ctx.log.warn(`OpenAPI: ${problem}`);
        }
      }
      return built;
    };

    // Applies `access` to a request. Throws the kit's 401 or 403.
    const check = async (req: Parameters<typeof ctx.authorize>[0]): Promise<void> => {
      if (access === 'signed-in') identity!.require(req);
      else if (access === 'permission') await ctx.authorize(req, READ_PERMISSION);
    };

    // The contract route is wrapped in the response envelope, which is what the typed client
    // reads. `access` is applied here, so the route's auth is derived from it.
    const guarded: ContractLike = {
      ...contract,
      routes: {
        getDocument: {
          ...contract.routes.getDocument,
          auth: access === 'public' ? 'public' : 'required',
          ...(access === 'permission' ? { permission: READ_PERMISSION } : {}),
        },
      },
    };
    const handlers: RouteHandlers<typeof contract> = {
      getDocument: () =>
        document().document as Record<string, unknown> & {
          openapi: string;
          info: { title: string; version: string };
          paths: Record<string, Record<string, unknown>>;
        },
    };
    ctx.routes(guarded as typeof contract, handlers);

    // The bare document, for tools that read OpenAPI (client generators, API explorers). Written
    // straight to the response because the kit's routes always wrap their result in the envelope;
    // it applies the same access check and answers failures in the kit's error envelope.
    ctx.app.get(DOCUMENT_PATH, async (req: any, res: any) => {
      try {
        await check(req);
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(200).json(document().document);
      } catch (err) {
        const { status, body } = toErrorResponse(err, ctx.log, `GET ${DOCUMENT_PATH}`);
        res.status(status).json(body);
      }
    });
  },
});

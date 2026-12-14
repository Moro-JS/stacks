// A stack with the security module and one probe module whose routes answer in the ways a real
// API does: data, a thrown client error, a crash, and a body echo.
import {
  createStack,
  defineModule,
  forbidden,
  type CreateStackOptions,
  type Stack,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import security from '../index.js';

const probe = defineModule({
  manifest: {
    name: 'probe',
    version: '1.0.0',
    kind: 'feature',
    description: 'Routes to look at the response headers of.',
    stacks: '^1.1.0',
    publisher: 'test',
    license: 'MIT',
    server: { runs: ['api'] },
  },
  setup(ctx) {
    ctx.route({ method: 'GET', path: '/ok', auth: 'public', handler: () => ({ ok: true }) });
    ctx.route({
      method: 'GET',
      path: '/forbidden',
      auth: 'public',
      handler: () => {
        throw forbidden('No');
      },
    });
    ctx.route({
      method: 'GET',
      path: '/crash',
      auth: 'public',
      handler: () => {
        throw new Error('boom');
      },
    });
    ctx.route({
      method: 'POST',
      path: '/echo',
      auth: 'public',
      handler: req => ({ received: JSON.stringify(req.body ?? null).length }),
    });
  },
});

export const stacks: Stack[] = [];

export async function closeStacks(): Promise<void> {
  while (stacks.length > 0) await stacks.pop()!.close();
}

export async function boot(
  port: number,
  options: unknown = undefined,
  extra: Partial<CreateStackOptions> = {}
): Promise<string> {
  const { env, ...rest } = extra;
  const stack = await createStack({
    process: 'api',
    modules: [security, probe],
    db,
    roles: {},
    env: { DATABASE_URL: process.env.DATABASE_URL, ...(env ?? {}) },
    config: options === undefined ? undefined : { modules: { security: options } },
    ...rest,
  } as CreateStackOptions);
  await stack.listen(port);
  stacks.push(stack);
  return `http://127.0.0.1:${port}`;
}

/** The headers of a response as a plain lower-cased object. */
export const headersOf = (res: Response): Record<string, string> =>
  Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v]));

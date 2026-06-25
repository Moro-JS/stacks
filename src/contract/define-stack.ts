import type { Moro } from '@morojs/moro';
import type {
  StackContext,
  StackDefinition,
  StackDescription,
  StackFactory,
  StackInstance,
  StackPeerDependency,
  StackRuntime,
} from './types.js';
import { deepMerge } from './deep-merge.js';
import { createStackLogger } from './logger.js';

function resolveList<TConfig, R>(
  value: R[] | ((config: TConfig) => R[]) | undefined,
  config: TConfig
): R[] {
  if (!value) return [];
  return typeof value === 'function' ? (value as (config: TConfig) => R[])(config) : value;
}

/**
 * Define a stack: a reusable, introspectable composition of MoroJS modules.
 *
 * Returns a factory `(options?) => StackInstance`. The instance is a function you
 * pass to `app.use(...)` (MoroJS runs it as an async setup function) that is also
 * decorated with metadata, so the catalog/CLI/docs can describe a stack without
 * booting an app.
 *
 * @example
 * ```ts
 * export const apiStack = defineStack<ApiStackOptions, ApiStackConfig>({
 *   name: 'api',
 *   version: '1.0.0',
 *   description: 'A clean REST API baseline',
 *   jobToBeDone: 'Stand up a production-grade API with validation, errors, docs',
 *   category: 'api',
 *   defaults: { docs: true, rateLimit: { requests: 100, window: 60_000 } },
 *   composes: ['REST routing', 'Zod validation', 'rate limiting', 'Swagger docs'],
 *   setup: async ({ app, config, logger }) => {
 *     // ...wire the app...
 *   },
 * });
 *
 * const app = await createApp();
 * await app.use(apiStack({ docs: true }));
 * ```
 */
export function defineStack<TOptions extends object, TConfig = Required<TOptions>>(
  def: StackDefinition<TOptions, TConfig>
): StackFactory<TOptions, TConfig> {
  const runtimes: StackRuntime[] = def.runtimes ?? ['node'];

  return (options?: TOptions): StackInstance<TConfig> => {
    const userOptions = (options ?? {}) as TOptions;

    // Resolve config. If `defaults` is a function it already incorporates the
    // user's options (it IS the resolver), so we must NOT deep-merge the raw
    // options again — that would clobber resolved objects (e.g. a user's
    // `docs: true` overwriting the resolved `{ basePath: '/docs', ... }`). A
    // static `defaults` object, by contrast, is merged with the user's overrides.
    let config: TConfig;
    if (typeof def.defaults === 'function') {
      config = (def.defaults as (o: TOptions) => TConfig)(userOptions);
    } else {
      config = deepMerge(def.defaults, userOptions as unknown as Partial<TConfig>);
    }
    if (def.normalize) config = def.normalize(config);

    const logger = createStackLogger(def.name);

    const describe = (): StackDescription => ({
      name: def.name,
      version: def.version,
      description: def.description,
      jobToBeDone: def.jobToBeDone,
      category: def.category,
      runtimes,
      composes: resolveList<TConfig, string>(def.composes, config),
      peerDependencies: resolveList<TConfig, StackPeerDependency>(def.peerDependencies, config),
      provides: resolveList<TConfig, string>(def.provides, config),
      config: config as unknown as Record<string, unknown>,
    });

    // The instance IS the setup function passed to `app.use(...)`. Arity 1 so
    // MoroJS's `use()` runs it as `await fn(app)`.
    const instance = (async (app: Moro): Promise<void> => {
      const runtime = (
        typeof app.getRuntimeType === 'function' ? app.getRuntimeType() : 'node'
      ) as StackRuntime;

      if (!runtimes.includes(runtime)) {
        logger.warn(
          `Stack "${def.name}" does not officially support the "${runtime}" runtime ` +
            `(supported: ${runtimes.join(', ')}). Continuing — some features may not work.`
        );
      }

      const ctx: StackContext<TConfig> = { app, config, logger, runtime };
      logger.debug(`Wiring "${def.name}" v${def.version}`);
      await def.setup(ctx);
      logger.info(`"${def.name}" stack ready`);
    }) as StackInstance<TConfig>;

    Object.defineProperties(instance, {
      name: { value: def.name, enumerable: true, configurable: true },
      version: { value: def.version, enumerable: true },
      description: { value: def.description, enumerable: true },
      jobToBeDone: { value: def.jobToBeDone, enumerable: true },
      category: { value: def.category, enumerable: true },
      runtimes: { value: runtimes, enumerable: true },
      config: { value: config, enumerable: true },
      provides: {
        value: resolveList<TConfig, string>(def.provides, config),
        enumerable: true,
      },
      describe: { value: describe, enumerable: true },
      _morojsStack: { value: true, enumerable: true },
    });

    return instance;
  };
}

/** Runtime type-guard: is `value` a stack instance produced by {@link defineStack}? */
export function isStack(value: unknown): value is StackInstance {
  return typeof value === 'function' && (value as { _morojsStack?: boolean })._morojsStack === true;
}

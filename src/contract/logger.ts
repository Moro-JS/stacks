import { createFrameworkLogger } from '@morojs/moro';
import type { StackLogger } from './types.js';

/**
 * Build a {@link StackLogger} scoped to a stack, backed by MoroJS's own framework
 * logger so stack output is formatted/filtered consistently with the rest of the
 * app (honours `LOG_LEVEL`, structured output in prod, etc.).
 */
export function createStackLogger(name: string): StackLogger {
  const log: any = createFrameworkLogger(`stacks:${name}`);
  const context = `stacks:${name}`;

  const wrap =
    (level: 'info' | 'warn' | 'error' | 'debug') =>
    (message: string, ...meta: unknown[]) => {
      const metadata = meta.length ? { details: meta.length === 1 ? meta[0] : meta } : undefined;
      log[level](message, context, metadata);
    };

  return {
    info: wrap('info'),
    warn: wrap('warn'),
    error: wrap('error'),
    debug: wrap('debug'),
  };
}

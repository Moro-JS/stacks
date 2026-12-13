// A tiny logger interface so the kit and its modules do not depend on MoroJS's logger types.
import { createFrameworkLogger } from '@morojs/moro';

export interface KitLogger {
  debug(message: string, ...meta: unknown[]): void;
  info(message: string, ...meta: unknown[]): void;
  warn(message: string, ...meta: unknown[]): void;
  error(message: string, ...meta: unknown[]): void;
}

const toMeta = (meta: unknown[]): Record<string, unknown> | undefined =>
  meta.length > 0 ? { meta: meta.length === 1 ? meta[0] : meta } : undefined;

/** The framework logger, tagged with a context such as the module's name. */
export function createLogger(context: string): KitLogger {
  const fw = createFrameworkLogger(context);
  return {
    debug: (message, ...meta) => fw.debug(message, context, toMeta(meta)),
    info: (message, ...meta) => fw.info(message, context, toMeta(meta)),
    warn: (message, ...meta) => fw.warn(message, context, toMeta(meta)),
    error: (message, ...meta) => fw.error(message, context, toMeta(meta)),
  };
}

/** Prefixes every message with a tag; used to scope an injected logger to a module. */
export function tagLogger(base: KitLogger, tag: string): KitLogger {
  return {
    debug: (m, ...a) => base.debug(`[${tag}] ${m}`, ...a),
    info: (m, ...a) => base.info(`[${tag}] ${m}`, ...a),
    warn: (m, ...a) => base.warn(`[${tag}] ${m}`, ...a),
    error: (m, ...a) => base.error(`[${tag}] ${m}`, ...a),
  };
}

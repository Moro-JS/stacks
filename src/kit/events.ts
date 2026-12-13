// The `events` capability, built only on QueueCapability.
//   emit            -> one `stack.event` job (in the caller's transaction)
//   worker, fan-out -> one `stack.deliver` job per subscribed module, dedupe key <event job>:<module>
//   worker, deliver -> that module's handler, with a deliveryId that is the same on every retry
import type { z } from 'zod';
import type { EventHandler, EventsCapability, QueueCapability, StackTx } from './capabilities.js';
import { describeError } from './errors.js';
import type { KitLogger } from './logger.js';

export const EVENT_JOB = 'stack.event';
export const DELIVER_JOB = 'stack.deliver';

interface EventPayload {
  name: string;
  payload: unknown;
}

interface DeliverPayload extends EventPayload {
  module: string;
  deliveryId: string;
}

export interface EventRuntime {
  /** The unscoped capability; module contexts wrap it with the naming check. */
  capability: EventsCapability;
  subscribe(module: string, event: string, handler: EventHandler): void;
  /** Registers the event's payload schema, taken from the emitting module's contract. */
  registerSchema(event: string, schema: z.ZodType): void;
  /** Registers the fan-out and delivery processors; worker processes only. */
  registerProcessors(): void;
}

export function createEventRuntime(queue: QueueCapability, log: KitLogger): EventRuntime {
  // event -> module -> handler. A module has one handler per event, so a retry of its
  // delivery can never re-run a handler that already succeeded.
  const subscribers = new Map<string, Map<string, EventHandler>>();
  const schemas = new Map<string, z.ZodType>();

  const capability: EventsCapability = {
    async emit(tx: StackTx | null, name: string, payload: unknown) {
      const schema = schemas.get(name);
      if (schema) {
        const result = schema.safeParse(payload);
        if (!result.success) {
          const why = result.error.issues
            .map(i => `${i.path.join('.') || '(payload)'}: ${i.message}`)
            .join('; ');
          throw new Error(`Event "${name}" payload is invalid: ${why}`);
        }
      }
      await queue.enqueue(EVENT_JOB, { name, payload } satisfies EventPayload, {
        ...(tx ? { tx } : {}),
      });
    },
  };

  return {
    capability,

    subscribe(module, event, handler) {
      let byModule = subscribers.get(event);
      if (!byModule) subscribers.set(event, (byModule = new Map()));
      if (byModule.has(module)) {
        throw new Error(`Module "${module}" already subscribes to "${event}"`);
      }
      byModule.set(module, handler);
    },

    registerSchema(event, schema) {
      schemas.set(event, schema);
    },

    registerProcessors() {
      queue.process(EVENT_JOB, async job => {
        const { name, payload } = job.payload as EventPayload;
        try {
          for (const module of subscribers.get(name)?.keys() ?? []) {
            const deliveryId = `${job.id}:${module}`;
            await queue.enqueue(
              DELIVER_JOB,
              { name, payload, module, deliveryId } satisfies DeliverPayload,
              { dedupeKey: deliveryId }
            );
          }
        } catch (err) {
          log.error(
            `Fan-out of event "${name}" failed (attempt ${job.attempt}): ${describeError(err)}`
          );
          throw err;
        }
      });

      queue.process(DELIVER_JOB, async job => {
        const { name, payload, module, deliveryId } = job.payload as DeliverPayload;
        const handler = subscribers.get(name)?.get(module);
        if (!handler) {
          log.warn(
            `No handler for "${name}" in module "${module}"; dropping delivery ${deliveryId}`
          );
          return;
        }
        try {
          await handler({ deliveryId, name, payload, attempt: job.attempt });
        } catch (err) {
          log.error(
            `Module "${module}" failed to handle event "${name}" (delivery ${deliveryId}, attempt ${job.attempt}): ${describeError(err)}`
          );
          throw err;
        }
      });
    },
  };
}

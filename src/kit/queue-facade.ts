// The `queue` capability modules see. It forwards to whichever queue is installed (a provider
// module's, or the in-memory one) and holds processor registrations until every module has been
// set up, so a module may register a worker before the provider's own setup has run.
import type {
  EnqueueOptions,
  JobHandler,
  ProcessOptions,
  QueueCapability,
} from './capabilities.js';

export interface QueueFacade extends QueueCapability {
  setTarget(queue: QueueCapability): void;
  hasTarget(): boolean;
  /** Hands buffered processors to the target; later `process` calls go straight through. */
  flush(): void;
  isStarted(): boolean;
}

export function createQueueFacade(): QueueFacade {
  let target: QueueCapability | null = null;
  let flushed = false;
  let started = false;
  const buffered: Array<[string, JobHandler, ProcessOptions | undefined]> = [];

  const need = (): QueueCapability => {
    if (!target) throw new Error('The queue is not ready yet: its provider has not been set up');
    return target;
  };

  return {
    setTarget(queue) {
      target = queue;
    },
    hasTarget: () => target !== null,
    flush() {
      flushed = true;
      for (const [name, handler, options] of buffered.splice(0))
        need().process(name, handler, options);
    },
    isStarted: () => started,
    enqueue: (name: string, payload: unknown, options?: EnqueueOptions) =>
      need().enqueue(name, payload, options),
    process(name, handler, options) {
      if (flushed) need().process(name, handler, options);
      else buffered.push([name, handler, options]);
    },
    async start() {
      await need().start();
      started = true;
    },
    async stop() {
      if (!started) return;
      started = false;
      await need().stop();
    },
  };
}

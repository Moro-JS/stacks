# Upgrading billing

## 1.1.0

Nothing is required. Without any configuration billing sells the same free, pro and team plans as before.

The plans are now an option set by the app, so changing them no longer means editing this module's source. Requires `@morojs/stacks` 1.1.0.

If you edited the `plans` list in `server/plans.ts`, it still works: that list is the default, and `update` merges the new `plans.ts` with your edit. To stop merging that file on every update, move your plans into `apps/api/src/stack.config.ts` and put `server/plans.ts` back to the shipped version:

```ts
import { defineStackConfig } from '@morojs/stacks/kit';
import type { ModuleOptions } from './modules.gen.js';

export const config = defineStackConfig<ModuleOptions>({
  modules: {
    billing: {
      plans: [
        // paste your plans here: { id, nameKey, priceCents, currency, features, limits }
      ],
    },
  },
});
```

A project created before 1.1.0 has no `stack.config.ts`; create it as above, run `morojs-stacks gen`, and pass `config` to `createStack` in `apps/api/src/api.ts`, `worker.ts` and `realtime.ts` (`import { config } from './stack.config.js';`, then `config,` next to `roles,`). The list must still contain a `free` plan priced 0. In Stripe mode, a plan other than `pro` and `team` carries its price id as `stripePriceId` in the plan.

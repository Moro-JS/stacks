// Settings for the modules you installed. A module with options (billing's plans, for example)
// documents them; set them here instead of editing the module's source, so updating the module
// stays easy. The type below knows every installed module: a mistyped name or a wrong value is a
// compile error, and `ModuleOptions` is rewritten by `gen` whenever you add or remove a module.
// This file is yours: gen never overwrites it.
//
//   modules: {
//     billing: {
//       plans: [
//         { id: 'free', nameKey: 'billing.plan.free', priceCents: 0, currency: 'usd', features: [], limits: { seats: 1 } },
//         { id: 'pro', nameKey: 'billing.plan.pro', priceCents: 1900, currency: 'usd', features: ['api-access'], limits: { seats: null } },
//       ],
//     },
//   },
import { defineStackConfig } from '@morojs/stacks/kit';
import type { ModuleOptions } from './modules.gen.js';

export const config = defineStackConfig<ModuleOptions>({
  modules: {},
});

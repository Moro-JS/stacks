import { createStack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { modules } from './modules.gen.js';
import { roles } from './roles.js';
import { config } from './stack.config.js';

// Ports, proxy trust and shutdown timing come from the environment (see .env.example); the kit
// reads them. Options given under `moro` here take precedence.
const stack = await createStack({
  process: 'realtime',
  modules,
  db,
  roles,
  config,
  moro: {
    // MoroJS logs at debug level unless told otherwise.
    logger: { level: (process.env.LOG_LEVEL ?? 'info') as 'info' },
  },
});
await stack.listen();

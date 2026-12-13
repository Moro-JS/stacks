import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';

export const Item = z.object({ id: z.string(), title: z.string() });

export const contract = defineContract({
  module: 'demo',
  routes: {
    listItems: { method: 'GET', path: '/items', auth: 'optional', response: z.array(Item) },
    // Needs a signed-in caller (the default), so a visitor with no session gets a 401.
    getPrivate: { method: 'GET', path: '/private', response: z.object({ note: z.string() }) },
    getSecret: {
      method: 'GET',
      path: '/secret',
      permission: 'demo:admin',
      response: z.object({ secret: z.string() }),
    },
  },
});

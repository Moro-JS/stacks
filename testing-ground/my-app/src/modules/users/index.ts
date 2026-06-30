import { defineModule, z } from '@morojs/moro';

// Example in-memory store so the app runs with zero external dependencies.
// Swap this for your database adapter when you're ready.
interface User {
  id: string;
  name: string;
  email: string;
}

const users: User[] = [{ id: '1', name: 'Ada Lovelace', email: 'ada@example.com' }];

const CreateUser = z.object({
  name: z.string().min(1),
  email: z.string().email(),
});

const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const usersModule = defineModule({
  name: 'users',
  version: '1.0.0',
  routes: [
    {
      method: 'GET',
      path: '/',
      validation: { query: ListQuery },
      handler: req => {
        const limit = req.query?.limit ?? users.length;
        return { success: true, data: users.slice(0, limit) };
      },
    },
    {
      method: 'POST',
      path: '/',
      validation: { body: CreateUser },
      handler: (req, res) => {
        const user: User = { id: String(users.length + 1), ...req.body };
        users.push(user);
        res.status(201);
        return { success: true, data: user };
      },
    },
    {
      method: 'GET',
      path: '/:id',
      handler: (req, res) => {
        const user = users.find(u => u.id === req.params.id);
        if (!user) {
          res.status(404);
          return { success: false, error: 'User not found' };
        }
        return { success: true, data: user };
      },
    },
  ],
});

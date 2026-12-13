import { fileURLToPath } from 'node:url';
import { migrate } from '@stack/db';

await migrate({
  url: process.env.DATABASE_URL as string,
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
});

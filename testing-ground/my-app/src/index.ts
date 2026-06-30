import { createApp } from '@morojs/moro';
import { apiStack, logRoutes } from '@morojs/stacks';
import { usersModule } from './modules/users/index.js';

// The apiStack preset wires security headers, CORS, compression, global rate
// limiting, health endpoints and Swagger docs. Everything below is yours to own.
const app = await createApp();
const config = app.getConfig();

await app.use(
  apiStack({
    name: 'my-app',
    docs: true,
    rateLimit: { requests: 100, window: 60_000 },
  })
);

// Your modules — scaffolded as owned code you can freely edit.
await app.loadModule(usersModule);

app.listen(() => {
  const PORT = config.server.port;
  console.log(`🚀 my-app listening on http://localhost:${PORT}`);
  // Prints every registered route (this stack's + your modules' + anything added
  // via `morojs add`), so what's actually mounted is always visible on boot.
  logRoutes(app);
  console.log(`   Docs:   http://localhost:${PORT}/docs`);
});

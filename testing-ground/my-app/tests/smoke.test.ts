import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '@morojs/moro';
import { apiStack } from '@morojs/stacks';
import { usersModule } from '../src/modules/users/index.js';

const PORT = 34101;
let app;

before(async () => {
  app = await createApp({ logger: false });
  await app.use(apiStack({ name: 'my-app', docs: false }));
  await app.loadModule(usersModule);
  await new Promise(resolve => app.listen(PORT, resolve));
});

after(async () => {
  await app.close();
});

test('health endpoint responds', async () => {
  const res = await fetch(`http://localhost:${PORT}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
});

test('users module lists and validates', async () => {
  const list = await fetch(`http://localhost:${PORT}/v1.0.0/users`);
  assert.equal(list.status, 200);

  const bad = await fetch(`http://localhost:${PORT}/v1.0.0/users`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '' }),
  });
  assert.ok(bad.status >= 400 && bad.status < 500);
});

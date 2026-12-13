import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Stack } from '@morojs/stacks/kit';
import { jobs } from '@stack/db/schema/queue-db';
import { boot, call, captureLogger, clean, handle, seed, testDb, type Logged } from './support.js';

const PORT = 37152;
const logged: Logged[] = [];
let stack: Stack;

beforeAll(async () => {
  await testDb.select().from(jobs).limit(1);
  stack = await boot({
    process: 'api',
    port: PORT,
    identity: false,
    logger: captureLogger(logged),
  });
});

afterAll(async () => {
  await stack.close();
  await handle.close();
});

beforeEach(clean);

describe('without an identity provider', () => {
  test('the module boots, provides the queue and says once why the admin API is off', () => {
    expect(stack.capabilities.queue).toBeDefined();
    const lines = logged.filter(l => l.message.includes('admin API is off'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'info' });
    expect(lines[0]!.message).toContain('no identity provider');
  });

  test('no admin route is registered, whoever asks', async () => {
    const id = await seed({ status: 'failed', finishedAt: new Date() });
    for (const [method, path] of [
      ['GET', '/stats'],
      ['GET', '/jobs'],
      ['GET', `/jobs/${id}`],
      ['POST', `/jobs/${id}/retry`],
      ['DELETE', `/jobs/${id}`],
    ]) {
      const reply = await call(PORT, method!, path!, {
        headers: { 'x-test-user': 'u|u@example.test|U', 'x-test-role': 'operator' },
      });
      expect(reply.status, `${method} ${path}`).toBe(404);
    }
    expect((await testDb.select().from(jobs)).map(r => r.id)).toEqual([id]);
  });

  test('the queue itself still works', async () => {
    const queue = stack.capabilities.queue!;
    const { enqueued } = await queue.enqueue('probe.work', { a: 1 });
    expect(enqueued).toBe(true);
  });
});

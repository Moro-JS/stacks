import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Stack } from '@morojs/stacks/kit';
import { subscriptions } from '@stack/db/schema/billing';
import { optionsSchema, plans } from '../plans.js';
import { boot, call, callModule, clean, handle, signIn, testDb } from './support.js';

const PORT = 36840;
const alice = signIn('u-alice');

// What an app writes in stack.config.ts: its own catalog, replacing the defaults.
const custom = [
  {
    id: 'free',
    nameKey: 'billing.plan.free',
    priceCents: 0,
    currency: 'usd',
    limits: { seats: 1 },
  },
  {
    id: 'starter',
    nameKey: 'billing.plan.starter',
    priceCents: 900,
    currency: 'eur',
    features: ['api-access'],
    limits: { seats: 3, projects: null },
  },
];

let stack: Stack;

beforeAll(async () => {
  await testDb.select().from(subscriptions).limit(1);
  stack = await boot({
    process: 'api',
    port: PORT,
    config: { modules: { billing: { plans: custom } } },
  });
});

afterAll(async () => {
  await stack.close();
  await handle.close();
});

beforeEach(clean);

describe('the plans option', () => {
  test('defaults to exactly the plans in plans.ts', () => {
    const parsed = optionsSchema.parse(undefined);
    expect(parsed.plans).toEqual(plans);
    expect(parsed.plans.map(p => p.id)).toEqual(['free', 'pro', 'team']);
    expect(optionsSchema.parse({}).plans).toEqual(plans);
  });

  test('the API lists the configured plans, not the defaults', async () => {
    const reply = await call(PORT, 'GET', '/plans');
    expect(reply.body.data.map((p: any) => p.id)).toEqual(['free', 'starter']);
    expect(reply.body.data[1]).toEqual({
      id: 'starter',
      nameKey: 'billing.plan.starter',
      priceCents: 900,
      currency: 'eur',
      features: ['api-access'],
      limits: { seats: 3, projects: null },
    });
    // Omitted features and limits are filled in.
    expect(reply.body.data[0]).toMatchObject({ features: [], limits: { seats: 1 } });
  });

  test('entitlements use the configured plans', async () => {
    const before = await callModule(PORT, 'gate', '/plan', { user: alice });
    expect(before.body.data).toMatchObject({
      plan: 'free',
      apiAccess: false,
      seats: 1,
      projects: null,
    });

    const subscribed = await call(PORT, 'POST', '/subscribe', {
      user: alice,
      body: { plan: 'starter' },
    });
    expect(subscribed.status).toBe(200);
    const after = await callModule(PORT, 'gate', '/plan', { user: alice });
    expect(after.body.data).toEqual({
      plan: 'starter',
      apiAccess: true,
      seats: 3,
      projects: null,
      unknown: null,
    });
    expect((await callModule(PORT, 'gate', '/pro-only', { user: alice })).status).toBe(200);
  });

  test('a default plan that the app removed cannot be sold', async () => {
    const reply = await call(PORT, 'POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ success: false, code: 'unknown_plan' });
  });
});

describe('an invalid plans option stops boot', () => {
  const bootWith = (plansOption: unknown) =>
    boot({
      process: 'api',
      port: PORT + 1,
      config: { modules: { billing: { plans: plansOption } } },
    });

  test('names the module and the field', async () => {
    const bad = [{ ...custom[0], priceCents: -5 }, custom[1]];
    const error = await bootWith(bad).then(
      () => null,
      (e: Error) => e
    );
    expect(error).not.toBeNull();
    expect(error!.message).toContain('Invalid module options');
    expect(error!.message).toContain('module "billing" option "plans.0.priceCents"');
  });

  test('requires a free plan that costs nothing, and unique ids', async () => {
    await expect(bootWith([custom[1]])).rejects.toThrow(
      /module "billing" option "plans": .*plan with id "free"/
    );
    await expect(bootWith([{ ...custom[0], priceCents: 100 }])).rejects.toThrow(
      /option "plans\.0\.priceCents": the "free" plan must cost 0/
    );
    await expect(bootWith([custom[0], custom[0]])).rejects.toThrow(
      /option "plans\.1\.id": "free" is listed twice/
    );
  });

  test('an empty list and an unknown module name are refused', async () => {
    await expect(bootWith([])).rejects.toThrow(/module "billing" option "plans"/);
    await expect(
      boot({ process: 'api', port: PORT + 1, config: { modules: { biling: {} } } })
    ).rejects.toThrow(/"biling", which is not an installed module \(installed: .*billing/);
  });
});

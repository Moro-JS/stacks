// billing module — functional subscriptions you own. Works out of the box in MOCK
// mode (zero infra, SQLite-backed) and switches to real Stripe Checkout + webhooks
// when STRIPE_SECRET_KEY is set.
//
// Wire it in your app entry (AFTER the auth module — billing reads req.auth):
//   import { authMiddleware, registerAuthRoutes } from './modules/auth/index.js';
//   import { registerBillingRoutes } from './modules/billing/index.js';
//   app.use(authMiddleware);          // populates req.auth on every request
//   registerAuthRoutes(app);
//   registerBillingRoutes(app);       // mounts /v1.0.0/billing/* routes
//
// Gate routes on an active plan with the requirePlan guard (via the route builder):
//   import { requirePlan } from './modules/billing/index.js';
//   app.get('/api/pro-feature').before(requirePlan('pro')).handler(() => ({ ok: true }));
//   app.get('/api/premium').before(requirePlan(['pro', 'team'])).handler(() => ({ ok: true }));
//
// NOTE: requires the auth module — req.auth must be populated for the authed routes
// and guards to work. Add the `auth` module first.
export { registerBillingRoutes } from './routes.js';
export { requirePlan, requireAuth } from './middleware.js';
export { store as billingStore } from './store.js';
export { PLANS, getPlan } from './plans.js';
export { billingConfig } from './config.js';
export { createBillingPortalSession } from './stripe.js';

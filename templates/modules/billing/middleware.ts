// Route guards for the billing module.
//
// This module stays INDEPENDENT of the auth module: it never imports from ../auth.
// Instead it READS `req.auth`, which the auth module's `authMiddleware` populates on
// every request: { isAuthenticated, user: { id, email, name, role, ... }, sessionId }.
// So: add the auth module (app.use(authMiddleware)) before these guards can work.
import { store } from './store.js';

type Next = (err?: unknown) => void;

// Mirror the auth module's response helpers so we degrade gracefully whether or not
// the framework provides res.unauthorized()/res.forbidden().
function unauthorized(res: any): void {
  if (typeof res.unauthorized === 'function') return res.unauthorized('Authentication required');
  res.status(401).json({ success: false, error: 'Authentication required' });
}
function forbidden(res: any, message: string): void {
  if (typeof res.forbidden === 'function') return res.forbidden(message);
  res.status(403).json({ success: false, error: message });
}

/**
 * Gate a route on authentication. Reads `req.auth` (set by the auth module) and
 * 401s if the request isn't authenticated. Use via the route builder's .before():
 *   app.get('/api/account').before(requireAuth()).handler(...)
 */
export const requireAuth = () => (req: any, res: any, next: Next) => {
  if (req.auth?.isAuthenticated) return next();
  unauthorized(res);
};

/**
 * Gate a route on the user's active subscription plan. Loads the subscription from
 * the store and calls next() only if status==='active' AND the plan is allowed;
 * otherwise 401 (not signed in) or 403 (wrong/inactive plan). Use via .before():
 *   app.get('/api/pro-feature').before(requirePlan('pro')).handler(...)
 *   app.get('/api/premium').before(requirePlan(['pro', 'team'])).handler(...)
 */
export const requirePlan =
  (plan: string | string[]) => (req: any, res: any, next: Next) => {
    const allowed = Array.isArray(plan) ? plan : [plan];
    if (!req.auth?.isAuthenticated) return unauthorized(res);

    const sub = store.getByUser(req.auth.user.id);
    if (sub && sub.status === 'active' && allowed.includes(sub.plan)) return next();

    forbidden(res, `Requires an active plan: ${allowed.join(' or ')}`);
  };

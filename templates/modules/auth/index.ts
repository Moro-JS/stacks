// auth module — functional email/password + JWT authentication you own. Includes
// OAuth (GitHub/Google) when provider creds are set, plus password reset, email
// verification, change-password and profile update.
//
// Wire it in your app entry:
//   import { authMiddleware, registerAuthRoutes } from './modules/auth/index.js';
//   app.use(authMiddleware);        // populates req.auth on every request
//   registerAuthRoutes(app);        // mounts /v1.0.0/auth/* (incl. OAuth + account) routes
//
// Verification/reset emails default to console output (zero infra). In production,
// wire a real transport once at startup:
//   import { setAuthMailer } from './modules/auth/index.js';
//   setAuthMailer(async ({ to, subject, text }) => { /* send via your provider */ });
//
// Protect routes with the guards (note: guards go through the route builder's
// .before(), NOT as positional args to app.get):
//   import { requireAuth, requireRole } from './modules/auth/index.js';
//   app.get('/v1.0.0/account').before(requireAuth()).handler(req => ({ user: req.auth.user }));
export {
  authMiddleware,
  requireAuth,
  requireRole,
  requireAdmin,
  requirePermission,
} from './middleware.js';
export { registerAuthRoutes } from './routes.js';
export { registerAccountRoutes } from './account-routes.js';
export { authConfig, oauthProviders } from './config.js';
export { store as authStore } from './store.js';
export { signJwt, verifyJwt } from './jwt.js';
export { hashPassword, verifyPassword } from './password.js';
export { issueSession, publicUser } from './session.js';
export { setAuthMailer, sendAuthEmail, type AuthMailer } from './mailer.js';

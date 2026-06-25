// Account-management routes mounted at /v1.0.0/auth/* — password reset, email
// verification, change-password and profile update. Registered from
// `registerAuthRoutes(app)` alongside the core auth routes. Verify/reset links are
// built from `authConfig.appUrl` and delivered via the pluggable mailer (mailer.ts).
import { randomBytes } from 'node:crypto';
import { authConfig } from './config.js';
import { hashPassword, verifyPassword } from './password.js';
import { store } from './store.js';
import { publicUser } from './session.js';
import { sendAuthEmail } from './mailer.js';

const PASSWORD_RESET = 'password_reset';
const EMAIL_VERIFICATION = 'email_verification';
const RESET_TTL = 60 * 60 * 1000; // 1h
const VERIFY_TTL = 24 * 60 * 60 * 1000; // 24h

/** Mint + email an email-verification token for a user. Shared with register. */
export async function sendVerificationEmail(user: { id: string; email: string }): Promise<void> {
  store.deleteUserTokensOfType(user.id, EMAIL_VERIFICATION);
  const token = randomBytes(32).toString('hex');
  store.createVerificationToken({
    identifier: user.id,
    token,
    type: EMAIL_VERIFICATION,
    expires: Date.now() + VERIFY_TTL,
  });
  const link = `${authConfig.appUrl}/verify-email?token=${token}`;
  await sendAuthEmail({
    to: user.email,
    subject: 'Verify your email',
    text: `Confirm your email address by visiting:\n\n${link}\n\nThis link expires in 24 hours.`,
  });
}

export function registerAccountRoutes(app: any): void {
  // Request a password-reset link. Always 200 — never leak whether the email exists.
  app.post('/v1.0.0/auth/forgot-password', async (req: any, res: any) => {
    const { email } = req.body ?? {};
    if (email) {
      const user = store.getUserByEmail(String(email));
      if (user) {
        store.deleteUserTokensOfType(user.id, PASSWORD_RESET);
        const token = randomBytes(32).toString('hex');
        store.createVerificationToken({
          identifier: user.id,
          token,
          type: PASSWORD_RESET,
          expires: Date.now() + RESET_TTL,
        });
        const link = `${authConfig.appUrl}/reset-password?token=${token}`;
        await sendAuthEmail({
          to: user.email,
          subject: 'Reset your password',
          text: `Reset your password by visiting:\n\n${link}\n\nThis link expires in 1 hour. If you didn't request this, ignore this email.`,
        });
      }
    }
    return { success: true };
  });

  // Complete a password reset with the emailed token.
  app.post('/v1.0.0/auth/reset-password', async (req: any, res: any) => {
    const { token, password } = req.body ?? {};
    if (!token) {
      res.status(400);
      return { success: false, error: 'A token is required' };
    }
    if (!password || String(password).length < 8) {
      res.status(400);
      return { success: false, error: 'Password must be at least 8 characters' };
    }
    const row = store.getVerificationToken(String(token));
    if (!row || row.type !== PASSWORD_RESET) {
      res.status(400);
      return { success: false, error: 'Invalid or expired token' };
    }
    const hashed = await hashPassword(String(password));
    store.updatePassword(row.identifier, hashed);
    store.deleteVerificationToken(row.token);
    return { success: true };
  });

  // Confirm an email address with the emailed token.
  app.post('/v1.0.0/auth/verify-email', (req: any, res: any) => {
    const { token } = req.body ?? {};
    if (!token) {
      res.status(400);
      return { success: false, error: 'A token is required' };
    }
    const row = store.getVerificationToken(String(token));
    if (!row || row.type !== EMAIL_VERIFICATION) {
      res.status(400);
      return { success: false, error: 'Invalid or expired token' };
    }
    store.setEmailVerified(row.identifier);
    store.deleteVerificationToken(row.token);
    return { success: true };
  });

  // Resend the verification email to the signed-in user.
  app.post('/v1.0.0/auth/resend-verification', async (req: any, res: any) => {
    if (!req.auth?.isAuthenticated) {
      res.status(401);
      return { success: false, error: 'Authentication required' };
    }
    await sendVerificationEmail({ id: req.auth.user.id, email: req.auth.user.email });
    return { success: true };
  });

  // Change the signed-in user's password (requires the current password).
  app.post('/v1.0.0/auth/change-password', async (req: any, res: any) => {
    if (!req.auth?.isAuthenticated) {
      res.status(401);
      return { success: false, error: 'Authentication required' };
    }
    const { currentPassword, newPassword } = req.body ?? {};
    const user = store.getUserById(req.auth.user.id);
    if (!user || !user.password) {
      res.status(401);
      return { success: false, error: 'Current password is incorrect' };
    }
    const ok = await verifyPassword(String(currentPassword ?? ''), user.password);
    if (!ok) {
      res.status(401);
      return { success: false, error: 'Current password is incorrect' };
    }
    if (!newPassword || String(newPassword).length < 8) {
      res.status(400);
      return { success: false, error: 'Password must be at least 8 characters' };
    }
    const hashed = await hashPassword(String(newPassword));
    store.updatePassword(user.id, hashed);
    return { success: true };
  });

  // Update the signed-in user's profile (currently just the display name).
  app.patch('/v1.0.0/auth/me', (req: any, res: any) => {
    if (!req.auth?.isAuthenticated) {
      res.status(401);
      return { success: false, error: 'Authentication required' };
    }
    const { name } = req.body ?? {};
    const updated = store.updateProfile(req.auth.user.id, { name });
    if (!updated) {
      res.status(404);
      return { success: false, error: 'User not found' };
    }
    return { success: true, data: { user: publicUser(updated) } };
  });
}

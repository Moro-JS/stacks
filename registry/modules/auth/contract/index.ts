import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';

export const AuthUser = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
});

/** Better Auth's default password bounds, set explicitly so the server and the forms share one value. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export const SocialProvider = z.object({
  id: z.enum(['github', 'google']),
  name: z.string(),
});

export const ProvidersResponse = z.object({ providers: z.array(SocialProvider) });

// The messages are keys in the module's web catalog, so a form can show them in any language.
const email = z.email({ message: 'auth.validation.emailInvalid' });
const required = (key: string) => z.string().trim().min(1, { message: key });
const newPassword = z
  .string()
  .min(PASSWORD_MIN_LENGTH, { message: 'auth.validation.passwordShort' })
  .max(PASSWORD_MAX_LENGTH, { message: 'auth.validation.passwordLong' });

/** The rules the sign-in and account forms check before they call the server. */
export const forms = {
  signIn: z.object({
    email,
    password: z.string().min(1, { message: 'auth.validation.passwordRequired' }),
  }),
  signUp: z.object({
    name: required('auth.validation.nameRequired'),
    email,
    password: newPassword,
  }),
  forgotPassword: z.object({ email }),
  resetPassword: z
    .object({ password: newPassword, confirm: z.string() })
    .refine(v => v.password === v.confirm, {
      message: 'auth.validation.passwordMismatch',
      path: ['confirm'],
    }),
  profile: z.object({ name: required('auth.validation.nameRequired') }),
  changePassword: z
    .object({
      currentPassword: z.string().min(1, { message: 'auth.validation.currentPasswordRequired' }),
      newPassword,
      confirm: z.string(),
    })
    .refine(v => v.newPassword === v.confirm, {
      message: 'auth.validation.passwordMismatch',
      path: ['confirm'],
    }),
};

export const MeResponse = z.object({ user: AuthUser.nullable() });

export const UserCreated = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string().nullable(),
});

// Better Auth's own routes (sign-in, sign-up, sessions) live under the same /api/auth prefix
// but are not part of this contract: they are Better Auth's wire format, not the platform's.
export const contract = defineContract({
  module: 'auth',
  routes: {
    me: { method: 'GET', path: '/me', auth: 'optional', response: MeResponse },
    // Public so the sign-in page can show the right buttons before anyone is signed in.
    providers: { method: 'GET', path: '/providers', auth: 'public', response: ProvidersResponse },
  },
  events: {
    'auth.user.created': UserCreated,
  },
});

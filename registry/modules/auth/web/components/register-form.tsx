'use client';
import { useRouter } from 'next/navigation';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { FormField } from '@stack/ui/components/form-field';
import { Input } from '@stack/ui/components/input';
import { PASSWORD_MIN_LENGTH, forms } from '@modules/auth-contract';
import { PageLink } from './page-link';
import { useState } from 'react';
import { failureKey, signUpEmail } from '../lib/client';
import { useAuthForm } from '../lib/use-auth-form';
import { FormMessages } from './form-messages';
import { SocialButtons, type SocialProviderInfo } from './social-buttons';

type Fields = 'name' | 'email' | 'password';

export function RegisterForm({
  next,
  providers,
}: {
  next: string;
  providers: SocialProviderInfo[];
}) {
  const t = useT();
  const router = useRouter();
  const form = useAuthForm<Fields>();
  const [socialError, setSocialError] = useState<string | null>(null);
  const [checkEmail, setCheckEmail] = useState(false);
  const suffix = next === '/' ? '' : `?next=${encodeURIComponent(next)}`;

  if (checkEmail) {
    return (
      <div className="grid gap-4" role="status">
        <p className="font-medium">{t('auth.register.checkEmail.title')}</p>
        <p className="text-sm text-muted-foreground">{t('auth.register.checkEmail.description')}</p>
        <PageLink
          className="text-sm text-primary underline-offset-4 hover:underline"
          href={`/login${suffix}`}
        >
          {t('auth.register.signIn')}
        </PageLink>
      </div>
    );
  }

  return (
    <div className="grid gap-4">
      <SocialButtons providers={providers} next={next} onError={setSocialError} />
      <form
        ref={form.ref}
        noValidate
        className="grid gap-4"
        onSubmit={form.handle(forms.signUp, async values => {
          setSocialError(null);
          const result = await signUpEmail(values);
          if (!result.ok) {
            const { failure } = result;
            if (failure.code?.startsWith('USER_ALREADY_EXISTS')) {
              return { fieldErrors: { email: 'auth.error.emailTaken' } };
            }
            if (failure.code === 'PASSWORD_TOO_SHORT') {
              return { fieldErrors: { password: 'auth.validation.passwordShort' } };
            }
            if (failure.code === 'PASSWORD_TOO_LONG') {
              return { fieldErrors: { password: 'auth.validation.passwordLong' } };
            }
            if (failure.code === 'INVALID_EMAIL') {
              return { fieldErrors: { email: 'auth.validation.emailInvalid' } };
            }
            return { formError: failureKey(failure) };
          }
          // With email verification required there is no session yet: the person must open the mail.
          if (!result.data?.token) {
            setCheckEmail(true);
            return {};
          }
          router.push(next);
          // The shell reads the session on the server, so it must render again to show the new one.
          router.refresh();
        })}
      >
        <FormMessages error={form.formError ?? socialError} alertRef={form.alertRef} />
        <FormField label={t('auth.field.name')} error={form.say(form.fieldErrors.name)} required>
          {field => (
            <Input {...field} name="name" autoComplete="name" required disabled={form.pending} />
          )}
        </FormField>
        <FormField label={t('auth.field.email')} error={form.say(form.fieldErrors.email)} required>
          {field => (
            <Input
              {...field}
              name="email"
              type="email"
              autoComplete="email"
              required
              disabled={form.pending}
            />
          )}
        </FormField>
        <FormField
          label={t('auth.field.password')}
          description={t('auth.field.passwordHint', { min: PASSWORD_MIN_LENGTH })}
          error={form.say(form.fieldErrors.password)}
          required
        >
          {field => (
            <Input
              {...field}
              name="password"
              type="password"
              autoComplete="new-password"
              required
              disabled={form.pending}
            />
          )}
        </FormField>
        <Button type="submit" disabled={form.pending}>
          {form.pending ? t('auth.register.submitting') : t('auth.register.submit')}
        </Button>
      </form>
      <p className="text-center text-sm text-muted-foreground">
        {t('auth.register.haveAccount')}{' '}
        <PageLink
          className="text-primary underline-offset-4 hover:underline"
          href={`/login${suffix}`}
        >
          {t('auth.register.signIn')}
        </PageLink>
      </p>
    </div>
  );
}

'use client';
import { useRouter } from 'next/navigation';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { FormField } from '@stack/ui/components/form-field';
import { Input } from '@stack/ui/components/input';
import { forms } from '@modules/auth-contract';
import { PageLink } from './page-link';
import { useState } from 'react';
import { failureKey, sendVerificationEmail, signInEmail } from '../lib/client';
import { useAuthForm } from '../lib/use-auth-form';
import { FormMessages } from './form-messages';
import { SocialButtons, type SocialProviderInfo } from './social-buttons';

export function LoginForm({ next, providers }: { next: string; providers: SocialProviderInfo[] }) {
  const t = useT();
  const router = useRouter();
  const form = useAuthForm<'email' | 'password'>();
  const [socialError, setSocialError] = useState<string | null>(null);
  // Set when the refusal was "verify your email first": the address that was tried.
  const [unverified, setUnverified] = useState<string | null>(null);
  const [resend, setResend] = useState<'idle' | 'sending' | 'sent' | string>('idle');
  const suffix = next === '/' ? '' : `?next=${encodeURIComponent(next)}`;

  return (
    <div className="grid gap-4">
      <SocialButtons providers={providers} next={next} onError={setSocialError} />
      <form
        ref={form.ref}
        noValidate
        className="grid gap-4"
        onSubmit={form.handle(forms.signIn, async values => {
          setSocialError(null);
          setUnverified(null);
          setResend('idle');
          const result = await signInEmail(values);
          if (!result.ok) {
            if (result.failure.code === 'EMAIL_NOT_VERIFIED') setUnverified(values.email);
            return { formError: failureKey(result.failure) };
          }
          router.push(next);
          // The shell reads the session on the server, so it must render again to show the new one.
          router.refresh();
        })}
      >
        <FormMessages error={form.formError ?? socialError} alertRef={form.alertRef} />
        {unverified && form.formError === 'auth.error.emailNotVerified' ? (
          <div className="text-sm">
            {resend === 'sent' ? (
              <p role="status">{t('auth.login.resent')}</p>
            ) : (
              <button
                type="button"
                className="text-primary underline-offset-4 hover:underline disabled:opacity-60"
                disabled={resend === 'sending'}
                onClick={async () => {
                  setResend('sending');
                  const result = await sendVerificationEmail(unverified);
                  // Same confirmation whatever the server knows; a failure is only reported when
                  // the request did not get through or is being limited.
                  const failed =
                    !result.ok && (result.failure.status === 0 || result.failure.status >= 429);
                  setResend(failed ? failureKey(result.failure) : 'sent');
                }}
              >
                {t('auth.login.resend')}
              </button>
            )}
            {resend.startsWith('auth.error.') ? (
              <p role="alert" className="mt-1 text-destructive">
                {t(resend)}
              </p>
            ) : null}
          </div>
        ) : null}
        <FormField label={t('auth.field.email')} error={form.say(form.fieldErrors.email)} required>
          {field => (
            <Input
              {...field}
              name="email"
              type="email"
              autoComplete="username"
              required
              disabled={form.pending}
            />
          )}
        </FormField>
        <FormField
          label={t('auth.field.password')}
          error={form.say(form.fieldErrors.password)}
          required
        >
          {field => (
            <Input
              {...field}
              name="password"
              type="password"
              autoComplete="current-password"
              required
              disabled={form.pending}
            />
          )}
        </FormField>
        <Button type="submit" disabled={form.pending}>
          {form.pending ? t('auth.login.submitting') : t('auth.login.submit')}
        </Button>
      </form>
      <div className="grid gap-1 text-center text-sm">
        <PageLink
          className="text-primary underline-offset-4 hover:underline"
          href="/forgot-password"
        >
          {t('auth.login.forgot')}
        </PageLink>
        <p className="text-muted-foreground">
          {t('auth.login.noAccount')}{' '}
          <PageLink
            className="text-primary underline-offset-4 hover:underline"
            href={`/register${suffix}`}
          >
            {t('auth.login.register')}
          </PageLink>
        </p>
      </div>
    </div>
  );
}

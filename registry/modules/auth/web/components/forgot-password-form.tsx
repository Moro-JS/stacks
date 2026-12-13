'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { FormField } from '@stack/ui/components/form-field';
import { Input } from '@stack/ui/components/input';
import { forms } from '@modules/auth-contract';
import { PageLink } from './page-link';
import { useState } from 'react';
import { failureKey, requestPasswordReset } from '../lib/client';
import { useAuthForm } from '../lib/use-auth-form';
import { FormMessages } from './form-messages';

export function ForgotPasswordForm() {
  const t = useT();
  const form = useAuthForm<'email'>();
  const [sent, setSent] = useState(false);

  if (sent) {
    return (
      <div className="grid gap-4" role="status">
        <p className="font-medium">{t('auth.forgot.sent.title')}</p>
        <p className="text-sm text-muted-foreground">{t('auth.forgot.sent.description')}</p>
        <PageLink className="text-sm text-primary underline-offset-4 hover:underline" href="/login">
          {t('auth.forgot.back')}
        </PageLink>
      </div>
    );
  }

  return (
    <div className="grid gap-4">
      <form
        ref={form.ref}
        noValidate
        className="grid gap-4"
        onSubmit={form.handle(forms.forgotPassword, async values => {
          const result = await requestPasswordReset(values);
          // Same confirmation whether or not the address has an account. Only a failure that says
          // nothing about the address (the request did not arrive, or is being limited) is shown.
          if (!result.ok && (result.failure.status === 0 || result.failure.status >= 429)) {
            return { formError: failureKey(result.failure) };
          }
          setSent(true);
          return {};
        })}
      >
        <FormMessages error={form.formError} alertRef={form.alertRef} />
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
        <Button type="submit" disabled={form.pending}>
          {form.pending ? t('auth.forgot.submitting') : t('auth.forgot.submit')}
        </Button>
      </form>
      <PageLink
        className="text-center text-sm text-primary underline-offset-4 hover:underline"
        href="/login"
      >
        {t('auth.forgot.back')}
      </PageLink>
    </div>
  );
}

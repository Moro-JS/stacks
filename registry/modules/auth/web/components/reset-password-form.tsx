'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { FormField } from '@stack/ui/components/form-field';
import { Input } from '@stack/ui/components/input';
import { PASSWORD_MIN_LENGTH, forms } from '@modules/auth-contract';
import { PageLink } from './page-link';
import { useState } from 'react';
import { failureKey, resetPassword } from '../lib/client';
import { useAuthForm } from '../lib/use-auth-form';
import { FormMessages } from './form-messages';

type Fields = 'password' | 'confirm';

export function ResetPasswordForm({ token }: { token: string | undefined }) {
  const t = useT();
  const form = useAuthForm<Fields>();
  const [done, setDone] = useState(false);
  const [linkBroken, setLinkBroken] = useState(!token);

  if (done) {
    return (
      <div className="grid gap-4" role="status">
        <p className="font-medium">{t('auth.reset.done.title')}</p>
        <p className="text-sm text-muted-foreground">{t('auth.reset.done.description')}</p>
        <PageLink className="text-sm text-primary underline-offset-4 hover:underline" href="/login">
          {t('auth.reset.done.signIn')}
        </PageLink>
      </div>
    );
  }

  if (linkBroken) {
    return (
      <div className="grid gap-4">
        <p role="alert" className="font-medium">
          {t('auth.reset.invalid.title')}
        </p>
        <p className="text-sm text-muted-foreground">{t('auth.reset.invalid.description')}</p>
        <PageLink
          className="text-sm text-primary underline-offset-4 hover:underline"
          href="/forgot-password"
        >
          {t('auth.reset.invalid.request')}
        </PageLink>
      </div>
    );
  }

  return (
    <form
      ref={form.ref}
      noValidate
      className="grid gap-4"
      onSubmit={form.handle(forms.resetPassword, async values => {
        const result = await resetPassword({ newPassword: values.password, token });
        if (!result.ok) {
          const code = result.failure.code;
          if (code === 'INVALID_TOKEN' || code === 'TOKEN_EXPIRED') {
            setLinkBroken(true);
            return {};
          }
          if (code === 'PASSWORD_TOO_SHORT') {
            return { fieldErrors: { password: 'auth.validation.passwordShort' } };
          }
          if (code === 'PASSWORD_TOO_LONG') {
            return { fieldErrors: { password: 'auth.validation.passwordLong' } };
          }
          return { formError: failureKey(result.failure) };
        }
        setDone(true);
        return {};
      })}
    >
      <FormMessages error={form.formError} alertRef={form.alertRef} />
      <FormField
        label={t('auth.field.newPassword')}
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
      <FormField
        label={t('auth.field.confirm')}
        error={form.say(form.fieldErrors.confirm)}
        required
      >
        {field => (
          <Input
            {...field}
            name="confirm"
            type="password"
            autoComplete="new-password"
            required
            disabled={form.pending}
          />
        )}
      </FormField>
      <Button type="submit" disabled={form.pending}>
        {form.pending ? t('auth.reset.submitting') : t('auth.reset.submit')}
      </Button>
    </form>
  );
}

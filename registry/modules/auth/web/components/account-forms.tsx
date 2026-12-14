'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@stack/ui/components/card';
import { FormField } from '@stack/ui/components/form-field';
import { Input } from '@stack/ui/components/input';
import { PASSWORD_MIN_LENGTH, forms } from '@modules/auth-contract';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  changePassword,
  failureKey,
  getAuthSession,
  sendVerificationEmail,
  updateName,
} from '../lib/client';
import { useAuthForm } from '../lib/use-auth-form';
import { FormMessages } from './form-messages';

export function ProfileForm({ name }: { name: string }) {
  const t = useT();
  const router = useRouter();
  const form = useAuthForm<'name'>();
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('auth.account.name.title')}</CardTitle>
        <CardDescription>{t('auth.account.name.description')}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          ref={form.ref}
          noValidate
          className="grid max-w-sm gap-4"
          onSubmit={form.handle(forms.profile, async values => {
            const result = await updateName(values.name);
            if (!result.ok) return { formError: failureKey(result.failure) };
            // Re-renders the layout, so the user menu shows the new name straight away.
            router.refresh();
            return { notice: 'auth.account.name.saved' };
          })}
        >
          <FormMessages error={form.formError} notice={form.notice} alertRef={form.alertRef} />
          <FormField label={t('auth.field.name')} error={form.say(form.fieldErrors.name)} required>
            {field => (
              <Input {...field} name="name" defaultValue={name} autoComplete="name" required />
            )}
          </FormField>
          <div>
            <Button type="submit" disabled={form.pending}>
              {form.pending ? t('auth.account.saving') : t('auth.account.name.save')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

/** Whether the address is verified, and a way to get a new link when it is not. */
export function VerificationCard({ email }: { email: string }) {
  const t = useT();
  const [state, setState] = useState<'checking' | 'verified' | 'unverified'>('checking');
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ key: string; error: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    void getAuthSession().then(result => {
      if (!live) return;
      // When the state cannot be read, say nothing rather than something wrong.
      if (result.ok) setState(result.data?.user?.emailVerified ? 'verified' : 'unverified');
    });
    return () => {
      live = false;
    };
  }, []);

  const resend = async () => {
    setSending(true);
    setMessage(null);
    const result = await sendVerificationEmail(email);
    setSending(false);
    // The same confirmation whatever the server knows; only a request that did not get through
    // or is being limited is reported as a failure.
    const failed = !result.ok && (result.failure.status === 0 || result.failure.status >= 429);
    setMessage(
      failed
        ? { key: failureKey(result.failure), error: true }
        : { key: 'auth.account.verify.sent', error: false }
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('auth.account.verify.title')}</CardTitle>
        <CardDescription>
          {t(
            state === 'checking'
              ? 'auth.account.verify.checking'
              : state === 'verified'
                ? 'auth.account.verify.verified'
                : 'auth.account.verify.unverified'
          )}
        </CardDescription>
      </CardHeader>
      {state === 'unverified' ? (
        <CardContent className="grid gap-4">
          <FormMessages
            error={message?.error ? message.key : null}
            notice={message && !message.error ? message.key : null}
          />
          <div>
            <Button
              type="button"
              variant="outline"
              disabled={sending}
              onClick={() => void resend()}
            >
              {sending ? t('auth.account.verify.sending') : t('auth.account.verify.resend')}
            </Button>
          </div>
        </CardContent>
      ) : null}
    </Card>
  );
}

type PasswordFields = 'currentPassword' | 'newPassword' | 'confirm';

export function PasswordForm() {
  const t = useT();
  const form = useAuthForm<PasswordFields>();
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('auth.account.password.title')}</CardTitle>
        <CardDescription>{t('auth.account.password.description')}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          ref={form.ref}
          noValidate
          className="grid max-w-sm gap-4"
          onSubmit={form.handle(forms.changePassword, async values => {
            const result = await changePassword({
              currentPassword: values.currentPassword,
              newPassword: values.newPassword,
              // Changing a password because it may be known to someone else should end their sessions.
              revokeOtherSessions: true,
            });
            if (!result.ok) {
              const code = result.failure.code;
              if (code === 'INVALID_PASSWORD') {
                return { fieldErrors: { currentPassword: 'auth.error.currentPasswordWrong' } };
              }
              if (code === 'PASSWORD_TOO_SHORT') {
                return { fieldErrors: { newPassword: 'auth.validation.passwordShort' } };
              }
              if (code === 'PASSWORD_TOO_LONG') {
                return { fieldErrors: { newPassword: 'auth.validation.passwordLong' } };
              }
              if (code === 'CREDENTIAL_ACCOUNT_NOT_FOUND') {
                return { formError: 'auth.error.noPassword' };
              }
              return { formError: failureKey(result.failure) };
            }
            form.ref.current?.reset();
            return { notice: 'auth.account.password.saved' };
          })}
        >
          <FormMessages error={form.formError} notice={form.notice} alertRef={form.alertRef} />
          <FormField
            label={t('auth.field.currentPassword')}
            error={form.say(form.fieldErrors.currentPassword)}
            required
          >
            {field => (
              <Input
                {...field}
                name="currentPassword"
                type="password"
                autoComplete="current-password"
                required
              />
            )}
          </FormField>
          <FormField
            label={t('auth.field.newPassword')}
            description={t('auth.field.passwordHint', { min: PASSWORD_MIN_LENGTH })}
            error={form.say(form.fieldErrors.newPassword)}
            required
          >
            {field => (
              <Input
                {...field}
                name="newPassword"
                type="password"
                autoComplete="new-password"
                required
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
              />
            )}
          </FormField>
          <div>
            <Button type="submit" disabled={form.pending}>
              {form.pending ? t('auth.account.saving') : t('auth.account.password.save')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

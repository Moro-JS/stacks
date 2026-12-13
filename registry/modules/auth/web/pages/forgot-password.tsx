import { getT } from '@morojs/stacks/web/react';
import { AuthHeading } from '../components/auth-heading';
import { ForgotPasswordForm } from '../components/forgot-password-form';

export default async function ForgotPasswordPage() {
  const t = await getT();
  return (
    <>
      <AuthHeading title={t('auth.forgot.title')} description={t('auth.forgot.description')} />
      <ForgotPasswordForm />
    </>
  );
}

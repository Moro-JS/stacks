import { getT } from '@morojs/stacks/web/react';
import { AuthHeading } from '../components/auth-heading';
import { ResetPasswordForm } from '../components/reset-password-form';
import { firstParam } from '../lib/safe-next';

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function ResetPasswordPage({ searchParams }: Props) {
  const [t, query] = [await getT(), await searchParams];
  return (
    <>
      <AuthHeading title={t('auth.reset.title')} description={t('auth.reset.description')} />
      <ResetPasswordForm token={firstParam(query.token) || undefined} />
    </>
  );
}

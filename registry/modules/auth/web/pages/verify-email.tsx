import { getT } from '@morojs/stacks/web/react';
import { AuthHeading } from '../components/auth-heading';
import { VerifyEmailStatus } from '../components/verify-email-status';
import { firstParam } from '../lib/safe-next';

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function VerifyEmailPage({ searchParams }: Props) {
  const [t, query] = [await getT(), await searchParams];
  return (
    <>
      <AuthHeading title={t('auth.verify.title')} />
      <VerifyEmailStatus token={firstParam(query.token) || undefined} />
    </>
  );
}

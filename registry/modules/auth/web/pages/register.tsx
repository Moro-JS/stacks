import { getSession, getT } from '@morojs/stacks/web/react';
import { redirect } from 'next/navigation';
import { AuthHeading } from '../components/auth-heading';
import { RegisterForm } from '../components/register-form';
import { loadProviders } from '../lib/providers';
import { safeNext } from '../lib/safe-next';

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function RegisterPage({ searchParams }: Props) {
  const [t, session, query] = [await getT(), await getSession(), await searchParams];
  const next = safeNext(query.next);
  if (session.user) redirect(next);
  return (
    <>
      <AuthHeading title={t('auth.register.title')} description={t('auth.register.description')} />
      <RegisterForm next={next} providers={await loadProviders()} />
    </>
  );
}

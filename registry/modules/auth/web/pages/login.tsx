import { getSession, getT } from '@morojs/stacks/web/react';
import { redirect } from 'next/navigation';
import { AuthHeading } from '../components/auth-heading';
import { LoginForm } from '../components/login-form';
import { loadProviders } from '../lib/providers';
import { safeNext } from '../lib/safe-next';

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function LoginPage({ searchParams }: Props) {
  const [t, session, query] = [await getT(), await getSession(), await searchParams];
  const next = safeNext(query.next);
  // Someone who is already signed in has nothing to do here.
  if (session.user) redirect(next);
  return (
    <>
      <AuthHeading title={t('auth.login.title')} description={t('auth.login.description')} />
      <LoginForm next={next} providers={await loadProviders()} />
    </>
  );
}

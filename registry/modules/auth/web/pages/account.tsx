import { Slot, getSession, getT } from '@morojs/stacks/web/react';
import { PageHeader } from '@stack/ui/components/page-header';
import { PasswordForm, ProfileForm, VerificationCard } from '../components/account-forms';

export default async function AccountPage() {
  const [t, session] = [await getT(), await getSession()];
  return (
    <>
      <PageHeader title={t('auth.account.title')} description={t('auth.account.description')} />
      <div className="grid max-w-2xl gap-6">
        <ProfileForm name={session.user?.name ?? ''} />
        <VerificationCard email={session.user?.email ?? ''} />
        <PasswordForm />
        {/* Other modules add their own cards to the account page here. */}
        <Slot name="auth.account-tabs" />
      </div>
    </>
  );
}

import { createServerClient } from '@morojs/client/http';
import { getSession, getShell, getT, serverClientOptions } from '@morojs/stacks/web/react';
import { buttonVariants } from '@stack/ui/components/button';
import { PageHeader } from '@stack/ui/components/page-header';
import Link from 'next/link';
import { contract } from '@modules/billing-contract';
import { PlanCard } from '../components/plan-card';

const BILLING = '/settings/billing';

// Public: the catalogue needs no sign-in, only the call to action depends on who is looking.
export default async function PricingPage() {
  const [t, session] = [await getT(), await getSession()];
  const api = createServerClient({ billing: contract }, await serverClientOptions());
  const plans = await api.billing.listPlans();
  const signIn = getShell().signInPath();
  const signedIn = session.user !== null;
  // With no identity module there is nowhere to sign in, so the link goes straight to billing.
  const href = signedIn || !signIn ? BILLING : `${signIn}?next=${encodeURIComponent(BILLING)}`;
  return (
    <main id="main" className="mx-auto w-full max-w-5xl px-4 py-12 sm:px-6">
      <PageHeader
        title={t('billing.pricing.title')}
        description={t('billing.pricing.description')}
      />
      <ul className="grid gap-4 md:grid-cols-3">
        {plans.map(plan => (
          <PlanCard
            key={plan.id}
            plan={plan}
            action={
              <Link
                href={href}
                className={buttonVariants({
                  variant: plan.priceCents === 0 ? 'outline' : 'default',
                })}
              >
                {signedIn || !signIn
                  ? t('billing.pricing.choose', { plan: t(plan.nameKey) })
                  : t('billing.pricing.signIn', { plan: t(plan.nameKey) })}
              </Link>
            }
          />
        ))}
      </ul>
      <p className="mt-6 text-sm text-muted-foreground">{t('billing.pricing.footer')}</p>
    </main>
  );
}

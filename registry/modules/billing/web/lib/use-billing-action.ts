'use client';
import { createClient } from '@morojs/client/http';
import { useT } from '@morojs/stacks/web/react';
import { toast } from '@stack/ui';
import { useRouter } from 'next/navigation';
import { useCallback, useState, useTransition } from 'react';
import { contract } from '@modules/billing-contract';

export const billingApi = createClient({ billing: contract }, { baseUrl: '/api' }).billing;

// Codes whose message lives in the catalogue as `billing.error.<code>`.
const KNOWN = new Set([
  'already_subscribed',
  'already_canceling',
  'not_canceling',
  'not_subscribed',
  'same_plan',
  'unknown_plan',
  'provider_mismatch',
  'not_available',
  'no_customer',
  'plan_required',
  'forbidden',
  'unauthenticated',
]);
// The page was showing something the server no longer agrees with; reload it so it catches up.
const STALE = new Set([
  'already_subscribed',
  'already_canceling',
  'not_canceling',
  'not_subscribed',
  'provider_mismatch',
]);

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 0 || code === 'network_error') return 'network';
  return typeof code === 'string' && KNOWN.has(code) ? code : 'unknown';
}

/**
 * Runs one billing call with a pending flag and a readable error, then reloads the server data.
 * The action may return `false` to say it is leaving the page (a checkout) and nothing should refresh.
 */
export function useBillingAction() {
  const t = useT();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (action: () => Promise<boolean | void>): Promise<boolean> => {
      setBusy(true);
      setError(null);
      let leaving = false;
      try {
        const stay = await action();
        if (stay === false) leaving = true;
        else startRefresh(() => router.refresh());
        return true;
      } catch (err) {
        const code = codeOf(err);
        const message = t(`billing.error.${code}`);
        setError(message);
        if (STALE.has(code)) {
          // The reload swaps the button that failed for the right one, which takes its inline
          // message with it, so the message is also shown where the reload cannot remove it.
          toast({ title: message, variant: 'destructive', duration: 10_000 });
          startRefresh(() => router.refresh());
        }
        return false;
      } finally {
        // Leaving for a checkout keeps the button busy until the browser has gone.
        if (!leaving) setBusy(false);
      }
    },
    [router, t]
  );

  return { run, pending: busy || refreshing, error, clear: () => setError(null) };
}

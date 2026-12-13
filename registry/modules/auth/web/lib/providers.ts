import { createServerClient } from '@morojs/client/http';
import { serverClientOptions } from '@morojs/stacks/web/react';
import { contract } from '@modules/auth-contract';

/** The social providers the api has keys for. A failure means none are offered, not a broken page. */
export async function loadProviders() {
  try {
    const api = createServerClient({ auth: contract }, await serverClientOptions());
    return (await api.auth.providers()).providers;
  } catch {
    return [];
  }
}

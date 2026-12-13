import { createClient } from '@morojs/client/http';
import { contract } from '@modules/tenancy-contract';
import { useMemo } from 'react';

/** The typed client for client components: same origin, cookies included. */
export function useTenancyApi() {
  return useMemo(() => createClient({ tenancy: contract }, { baseUrl: '/api' }).tenancy, []);
}

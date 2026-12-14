import { createClient } from '@morojs/client/http';
import { contract } from '@modules/uploads-contract';
import { useMemo } from 'react';

/** The typed client for client components: same origin, cookies included. */
export function useUploadsApi() {
  return useMemo(() => createClient({ uploads: contract }, { baseUrl: '/api' }).uploads, []);
}

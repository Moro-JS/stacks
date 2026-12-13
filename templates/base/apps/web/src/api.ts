// Server components and route handlers. Client components use `useApi()` from ./api-client.
import { createServerClient } from '@morojs/client/http';
import { serverClientOptions as shellClientOptions } from '@morojs/stacks/web/react';
import { headers } from 'next/headers';
import { apiBase } from './api-url';
import { contracts } from './contracts.gen';

/** What `createServerClient` needs for this request: the in-cluster address and the caller's cookie. */
export async function serverClientOptions() {
  return { baseUrl: `${apiBase()}/api`, headers: await headers() };
}

/** A typed client for every installed module's contract; forwards the request's cookie. */
export async function serverApi() {
  // The shell's options also turn a 401 during a server render into the sign-in redirect.
  return createServerClient(contracts, await shellClientOptions());
}

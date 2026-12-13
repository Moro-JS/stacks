'use client';
import { createClient } from '@morojs/client/http';
import { useMemo } from 'react';
import { contracts } from './contracts.gen';

/** A typed client for client components: same origin, sends cookies. */
export function useApi() {
  return useMemo(() => createClient(contracts, { baseUrl: '/api' }), []);
}

import { createClient } from '@morojs/client/http';
import { contract } from '@modules/queue-db-contract';

/** A typed client of this module's own routes, for client components: same origin, with cookies. */
export const queueApi = createClient({ 'queue-db': contract }, { baseUrl: '/api' })['queue-db'];

export type Job = Awaited<ReturnType<typeof queueApi.listJobs>>['jobs'][number];
export type JobDetail = Awaited<ReturnType<typeof queueApi.getJob>>;

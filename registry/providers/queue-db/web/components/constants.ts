// Shared by server and client components, so it cannot live in a 'use client' file: a server
// component importing a value from one gets a reference to it, not the value.
export const JOB_STATUSES = ['pending', 'active', 'done', 'failed'] as const;
export const JOBS_PATH = '/settings/jobs';

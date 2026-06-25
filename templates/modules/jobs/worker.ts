// Queue processor — owned code you edit. `registerJobs` wires this as the handler for
// your queue; the last `app.processQueue(name, handler)` registration wins, so this is
// where your real background work lives. Replace the body with whatever a job should do
// (send an email, resize an image, call an API, write to a DB, ...).
//
// `job.data` is whatever you passed to `app.addToQueue(name, data)`. This runs in the
// background with the retry / circuit-breaker resilience configured in index.ts.

/** Process a single job pulled off the queue. Returns when the job is done. */
export async function processJob(job: any): Promise<void> {
  const data = job?.data ?? {};
  // TODO: replace this with your real work. Throwing here triggers the retry policy.
  console.log('[jobs] processing job', job?.id ?? '(no id)', data);
}

/** The api's in-cluster address; read per request so one image runs anywhere. */
export function apiBase(): string {
  return process.env.API_INTERNAL_URL || 'http://localhost:3000';
}

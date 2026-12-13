// Liveness for the web unit. It deliberately does not call the api: a web pod is healthy when it
// can serve, and an api outage must not make Kubernetes restart the web pods as well.
export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
}

import { NextResponse, type NextRequest } from 'next/server';

// A layout is not told which page it wraps, and the sign-in redirect needs to send the visitor
// back there afterwards, so the path travels in a request header the proxy sets on every page.
export function proxy(request: NextRequest) {
  const url = request.nextUrl.clone();
  // Next's own prefetch parameter is not part of the address the visitor asked for.
  url.searchParams.delete('_rsc');
  const headers = new Headers(request.headers);
  headers.set('x-stack-path', `${url.pathname}${url.search}`);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ['/((?!api/|_next/|favicon\\.ico).*)'],
};

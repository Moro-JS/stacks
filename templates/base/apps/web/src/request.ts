import { registerShellState } from '@morojs/stacks/web/react';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { serverClientOptions } from './api';
import { requestLocale, requestMessages } from './i18n';
import { sessionOrEmpty } from './session';
import { shell } from './shell';

// Next.js renders only the segments that changed on a client-side navigation, and the root layout
// is not one of them. So nothing is set up per request by a layout: this registers, once when the
// server loads, how to build the shell state, and any server component below reaches the session,
// the text and the api (getSession(), getT(), <Slot>) with nothing called first. The values are
// read per request, from this request's cookies and headers.
registerShellState(() => ({
  shell,
  session: sessionOrEmpty,
  messages: requestMessages,
  locale: requestLocale,
  client: serverClientOptions,
  // An api call in a server render that answers 401 means the visitor is not signed in (or the
  // session ended since the layout checked), so it is sent to sign in as the layout would send
  // them. On the sign-in page itself it stays an error, so a failing call there cannot loop.
  onUnauthorized: async signInPath => {
    const path = await requestPath();
    const pathname = path.split('?')[0];
    if (pathname === signInPath || pathname.startsWith(`${signInPath}/`)) return;
    redirect(`${signInPath}?next=${encodeURIComponent(path)}`);
  },
}));

/** Where the visitor is going, as the proxy recorded it. Always a path on this site. */
export async function requestPath(): Promise<string> {
  const path = (await headers()).get('x-stack-path') ?? '/';
  return path.startsWith('/') && !path.startsWith('//') ? path : '/';
}

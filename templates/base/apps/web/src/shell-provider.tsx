'use client';
// `shell` holds functions, which a server component cannot pass to a client one, so this wrapper
// imports it on the client side and the layout passes only plain data.
import { ShellProvider } from '@morojs/stacks/web/react';
import type { Messages, ShellSession } from '@morojs/stacks/web';
import type { ReactNode } from 'react';
import { shell } from './shell';

export function AppShellProvider({
  session,
  messages,
  locale,
  children,
}: {
  session: ShellSession;
  messages: Messages;
  locale: string;
  children: ReactNode;
}) {
  return (
    <ShellProvider shell={shell} session={session} messages={messages} locale={locale}>
      {children}
    </ShellProvider>
  );
}

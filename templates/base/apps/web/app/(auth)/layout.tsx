import { Card, CardContent } from '@stack/ui/components/card';
import type { ReactNode } from 'react';
import { ShellScope } from '../../src/shell-scope';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <ShellScope>
      <main className="grid min-h-screen place-items-center bg-muted/40 p-4">
        <div className="w-full max-w-sm">
          <p className="mb-4 text-center text-lg font-semibold tracking-tight">{'{{name}}'}</p>
          <Card>
            <CardContent>{children}</CardContent>
          </Card>
        </div>
      </main>
    </ShellScope>
  );
}

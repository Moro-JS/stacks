import type { ReactNode } from 'react';
import { ShellScope } from '../../src/shell-scope';

// Pages in this group supply their whole page: no navigation, no card.
export default function BareLayout({ children }: { children: ReactNode }) {
  return <ShellScope>{children}</ShellScope>;
}

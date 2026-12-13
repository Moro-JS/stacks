import Link from 'next/link';
import type { ComponentProps } from 'react';

/** A link to another page of this module, with the styling every such link shares. */
export function PageLink({ className, ...props }: ComponentProps<typeof Link>) {
  return (
    <Link className={className ?? 'text-primary underline-offset-4 hover:underline'} {...props} />
  );
}

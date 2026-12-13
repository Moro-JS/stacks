'use client';
import { Icon } from '@stack/ui/components/icon';
import { cn } from '@stack/ui/lib/utils';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

function isActive(pathname: string, href: string, exact: boolean): boolean {
  if (href === '/' || exact) return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function NavLink({
  href,
  icon,
  exact = false,
  variant = 'nav',
  children,
}: {
  href: string;
  icon?: string;
  exact?: boolean;
  variant?: 'nav' | 'tab';
  children: ReactNode;
}) {
  const active = isActive(usePathname(), href, exact);
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors',
        active
          ? 'bg-secondary text-secondary-foreground'
          : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
        variant === 'tab' && 'whitespace-nowrap'
      )}
    >
      {icon ? <Icon name={icon} /> : null}
      <span className="truncate">{children}</span>
    </Link>
  );
}

'use client';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  Icon,
} from '@stack/ui';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';

/** The sidebar as a drawer, for screens too narrow to keep it beside the page. */
export function MobileNav({
  openLabel,
  closeLabel,
  title,
  children,
}: {
  openLabel: string;
  closeLabel: string;
  title: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  // Following a link inside the drawer is a navigation; the drawer should not stay over the page.
  useEffect(() => setOpen(false), [pathname]);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        className="inline-flex size-9 items-center justify-center rounded-md hover:bg-accent md:hidden"
        aria-label={openLabel}
      >
        <Icon name="menu" className="size-5" />
      </DialogTrigger>
      <DialogContent variant="drawer" closeLabel={closeLabel} className="flex flex-col bg-sidebar">
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">{title}</DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  );
}

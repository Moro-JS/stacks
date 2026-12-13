'use client';
import { Button } from '@stack/ui/components/button';
import { Icon } from '@stack/ui/components/icon';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from '@stack/ui/components/sheet';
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
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        render={<Button variant="ghost" size="icon" className="md:hidden" />}
        aria-label={openLabel}
      >
        <Icon name="menu" className="size-5" />
      </SheetTrigger>
      <SheetContent side="left" showCloseButton={false} className="bg-sidebar">
        <SheetTitle className="sr-only">{title}</SheetTitle>
        <SheetDescription className="sr-only">{title}</SheetDescription>
        <SheetClose
          render={<Button variant="ghost" size="icon-sm" className="absolute right-2 top-2" />}
          aria-label={closeLabel}
        >
          <Icon name="x" />
        </SheetClose>
        {children}
      </SheetContent>
    </Sheet>
  );
}

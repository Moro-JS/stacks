'use client';
import * as ToastPrimitive from '@radix-ui/react-toast';
import { useSyncExternalStore, type ReactNode } from 'react';
import { cn } from './cn';
import { Icon } from './icon';

export type ToastVariant = 'default' | 'success' | 'destructive';

export interface ToastOptions {
  title: ReactNode;
  description?: ReactNode;
  variant?: ToastVariant;
  /** Milliseconds before it closes itself; default 5000. */
  duration?: number;
}

interface ToastEntry extends ToastOptions {
  id: number;
}

// A tiny store, so `toast()` works from any client code without a provider of its own.
let entries: ToastEntry[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = (): void => listeners.forEach(l => l());

/** Shows a message. Needs a `<Toaster />` mounted somewhere above (the root layout has one). */
export function toast(options: ToastOptions): number {
  const id = nextId++;
  entries = [...entries, { ...options, id }];
  emit();
  return id;
}

function dismiss(id: number): void {
  entries = entries.filter(e => e.id !== id);
  emit();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = (): ToastEntry[] => entries;
// One array for every call: React compares snapshots by identity and reports a loop otherwise.
const NO_ENTRIES: ToastEntry[] = [];
const serverSnapshot = (): ToastEntry[] => NO_ENTRIES;

const variants: Record<ToastVariant, string> = {
  default: 'border-border',
  success: 'border-success/50',
  destructive: 'border-destructive/50',
};

export function Toaster({ closeLabel = 'Dismiss', regionLabel = 'Notifications' }: {
  closeLabel?: string;
  regionLabel?: string;
}) {
  const current = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  return (
    <ToastPrimitive.Provider label={regionLabel} swipeDirection="right">
      {current.map(t => (
        <ToastPrimitive.Root
          key={t.id}
          duration={t.duration ?? 5000}
          onOpenChange={open => {
            if (!open) dismiss(t.id);
          }}
          className={cn(
            'relative grid gap-1 rounded-lg border bg-card p-4 pr-10 text-card-foreground shadow-lg',
            'data-[state=open]:animate-[stack-slide-in_180ms_ease-out]',
            variants[t.variant ?? 'default']
          )}
        >
          <ToastPrimitive.Title className="text-sm font-medium">{t.title}</ToastPrimitive.Title>
          {t.description ? (
            <ToastPrimitive.Description className="text-sm text-muted-foreground">
              {t.description}
            </ToastPrimitive.Description>
          ) : null}
          <ToastPrimitive.Close
            aria-label={closeLabel}
            className="absolute right-2 top-2 inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
          >
            <Icon name="x" />
          </ToastPrimitive.Close>
        </ToastPrimitive.Root>
      ))}
      <ToastPrimitive.Viewport className="fixed bottom-0 right-0 z-[100] flex w-full max-w-sm flex-col gap-2 p-4 outline-none" />
    </ToastPrimitive.Provider>
  );
}

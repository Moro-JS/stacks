'use client';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useTransition } from 'react';

// Layouts are not rendered again on a client-side navigation inside one layout group, so the
// navigation frame and the settings list would keep showing what the session allowed when the page
// was first loaded, even after someone else changed the caller's role. This asks the server for
// fresh layouts at the moments a person expects it. `router.refresh()` keeps client state and, run
// in a transition, keeps the current screen until the new one is ready, so nothing flickers and
// typed input stays put.
const MIN_GAP_MS = 30_000;

const inSettings = (path: string): boolean => path === '/settings' || path.startsWith('/settings/');

export function FrameRefresh() {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, start] = useTransition();
  const busy = useRef(false);
  const last = useRef(0);
  const previous = useRef(pathname);
  busy.current = pending;

  const refresh = () => {
    if (busy.current) return;
    busy.current = true;
    start(() => router.refresh());
  };

  // Coming back to the tab or window after being away, at most once every 30 seconds. Leaving is
  // noted so the focus a page gets as it loads does not count as a return, and the two return
  // events (visible, focus) usually arrive together and make one refresh.
  useEffect(() => {
    let away = false;
    const leave = () => {
      away = true;
    };
    const back = () => {
      if (document.visibilityState !== 'visible' || !away) return;
      away = false;
      const now = Date.now();
      if (now - last.current < MIN_GAP_MS) return;
      last.current = now;
      refresh();
    };
    const visibility = () => (document.visibilityState === 'hidden' ? leave() : back());
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('blur', leave);
    window.addEventListener('focus', back);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('blur', leave);
      window.removeEventListener('focus', back);
    };
    // `refresh` only reads refs and stable functions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Arriving at a settings page by a link: the side list should match what the person may do now.
  // A refresh does not change the path, so this cannot trigger itself.
  useEffect(() => {
    const from = previous.current;
    previous.current = pathname;
    if (from !== pathname && inSettings(pathname)) refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  return null;
}

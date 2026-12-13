'use client';
import {
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from '@stack/ui';
import { useState } from 'react';
import { SCHEMES, SCHEME_COOKIE, parseScheme, type Scheme } from '../color-scheme';

/**
 * System, light or dark. The choice is a cookie, which the root layout turns into
 * <html data-theme> on the server (no flash), and it is applied here at once without a reload.
 */
export function ColorSchemeMenu({
  initial,
  label,
  names,
}: {
  initial: Scheme;
  label: string;
  names: Record<Scheme, string>;
}) {
  const [scheme, setScheme] = useState<Scheme>(initial);
  const choose = (value: string) => {
    const next = parseScheme(value);
    setScheme(next);
    const root = document.documentElement;
    if (next === 'system') delete root.dataset.theme;
    else root.dataset.theme = next;
    const age = next === 'system' ? 0 : 60 * 60 * 24 * 365;
    document.cookie = `${SCHEME_COOKIE}=${next}; path=/; max-age=${age}; samesite=lax`;
  };
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
        {label}
      </DropdownMenuLabel>
      <DropdownMenuRadioGroup value={scheme} onValueChange={choose}>
        {SCHEMES.map(value => (
          <DropdownMenuRadioItem key={value} value={value}>
            {names[value]}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </>
  );
}

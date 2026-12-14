'use client';
import {
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from '@stack/ui/components/dropdown-menu';
import { useTheme } from 'next-themes';
import { useEffect, useState } from 'react';

const SCHEMES = ['system', 'light', 'dark'] as const;
type Scheme = (typeof SCHEMES)[number];

/**
 * System, light or dark, through next-themes: the choice is kept in local storage and put on
 * <html> as a class before first paint.
 */
export function ColorSchemeMenu({
  label,
  names,
}: {
  label: string;
  names: Record<Scheme, string>;
}) {
  const { theme, setTheme } = useTheme();
  // The stored choice is not known on the server; show it once mounted.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuLabel>{label}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={mounted ? (theme ?? 'system') : 'system'}
          onValueChange={value => setTheme(value)}
        >
          {SCHEMES.map(value => (
            <DropdownMenuRadioItem key={value} value={value} closeOnClick>
              {names[value]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuGroup>
    </>
  );
}

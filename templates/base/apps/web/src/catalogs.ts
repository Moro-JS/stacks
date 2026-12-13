import type { Messages } from '@morojs/stacks/web';
import en from '../messages/en.json';

/**
 * The project's own text per locale; English is the fallback key by key. To add a language, add
 * messages/<locale>.json and list it here. Safe for client components (global-error uses it).
 */
export const catalogs: Record<string, Messages> = { en };

/** Locales this project has a catalog for. */
export const locales = Object.keys(catalogs);

/** Project text for a locale, falling back to English key by key. Wins over every module's text. */
export function projectMessages(locale: string): Messages {
  return locale === 'en' || !catalogs[locale]
    ? catalogs.en
    : { ...catalogs.en, ...catalogs[locale] };
}

/** Only the shell's own keys: enough for the root layout's error and not-found pages. */
export function shellOnly(messages: Messages): Messages {
  return Object.fromEntries(Object.entries(messages).filter(([key]) => key.startsWith('shell.')));
}

import { resolveLocale, type Messages } from '@morojs/stacks/web';
import { cookies, headers } from 'next/headers';
import { cache } from 'react';
import { locales, projectMessages } from './catalogs';
import { shell } from './shell';

export { locales };

/** `locale` cookie, then Accept-Language, then English. */
export const requestLocale = cache(
  async (): Promise<string> =>
    resolveLocale({
      cookie: (await cookies()).get('locale')?.value,
      acceptLanguage: (await headers()).get('accept-language'),
      supported: locales,
    })
);

/** Every module's text for this request's locale, with the project's own on top. */
export const requestMessages = cache(async (): Promise<Messages> => {
  const locale = await requestLocale();
  return shell.loadMessages(locale, projectMessages(locale));
});

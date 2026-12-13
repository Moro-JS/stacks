// Dates and money are formatted in the server components, in the page's locale, and passed to
// client components as text: the same string on the server and in the browser, so nothing can
// mismatch while hydrating.

/** `amount` is in the currency's smallest unit (cents); zero-decimal currencies need no division. */
export function formatMoney(amount: number, currency: string, locale: string): string {
  const format = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currency.toUpperCase(),
  });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  return format.format(amount / 10 ** digits);
}

export function formatNumber(value: number, locale: string): string {
  return new Intl.NumberFormat(locale).format(value);
}

// UTC, so a period that ends at midnight reads the same wherever the server runs.
export function formatDate(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(
    new Date(iso)
  );
}

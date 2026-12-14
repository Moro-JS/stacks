// The browser tells the api which organization it is working in through this cookie, because a
// page navigation cannot carry a header. The api checks membership on every request, so a stale
// or forged value is ignored there.
export const ORG_COOKIE = 'stack_org';

const secure = (): string => (window.location.protocol === 'https:' ? '; Secure' : '');

export function chooseOrg(id: string): void {
  document.cookie = `${ORG_COOKIE}=${encodeURIComponent(id)}; path=/; max-age=31536000; SameSite=Lax${secure()}`;
}

export function clearOrg(): void {
  document.cookie = `${ORG_COOKIE}=; path=/; max-age=0; SameSite=Lax${secure()}`;
}

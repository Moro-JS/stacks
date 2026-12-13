// Maps an api failure to a message key, so every message a person reads comes from the catalog.
const KEYS: Record<string, string> = {
  network_error: 'tenancy.error.network',
  validation_failed: 'tenancy.error.invalid',
  forbidden: 'tenancy.error.forbidden',
  unauthenticated: 'tenancy.error.unauthenticated',
  not_found: 'tenancy.error.notFound',
  last_owner: 'tenancy.error.lastOwner',
  personal_org: 'tenancy.error.personalOrg',
  invite_expired: 'tenancy.error.inviteExpired',
  invite_revoked: 'tenancy.error.inviteRevoked',
  invite_accepted: 'tenancy.error.inviteAccepted',
};

export function errorKey(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return (typeof code === 'string' && KEYS[code]) || 'tenancy.error.generic';
}

import { table, t } from '@morojs/stacks/kit';

export const orgs = table('tenancy_orgs', {
  id: t.id(),
  name: t.string(120),
  slug: t.string(64).unique(),
  createdBy: t.ref(),
  // Set only on a user's personal org; unique so a user has at most one.
  personalFor: t.ref().nullable().unique(),
  createdAt: t.createdAt(),
  updatedAt: t.updatedAt(),
});

export const members = table(
  'tenancy_members',
  {
    id: t.id(),
    orgId: t.fk(() => orgs, { onDelete: 'cascade' }),
    userId: t.ref(),
    role: t.enum(['owner', 'admin', 'member']).default('member'),
    createdAt: t.createdAt(),
  },
  { uniques: [['orgId', 'userId']], indexes: [['userId']] }
);

export const invites = table(
  'tenancy_invites',
  {
    id: t.id(),
    orgId: t.fk(() => orgs, { onDelete: 'cascade' }),
    email: t.string(255),
    role: t.enum(['owner', 'admin', 'member']).default('member'),
    token: t.token(64).unique(),
    invitedBy: t.ref(),
    expiresAt: t.timestamp(),
    acceptedAt: t.timestamp().nullable(),
    // Set when an admin withdraws the invite; the row stays so the link can say so.
    revokedAt: t.timestamp().nullable(),
    createdAt: t.createdAt(),
  },
  { indexes: [['orgId'], ['email']] }
);

import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';

export const OrgRole = z.enum(['owner', 'admin', 'member']);

export const Org = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  /** True for the organization every user gets on first use. */
  personal: z.boolean(),
  createdAt: z.string(),
});

export const OrgWithRole = Org.extend({ role: OrgRole });

export const Member = z.object({
  userId: z.string(),
  role: OrgRole,
  // Null when the identity provider no longer knows the user.
  email: z.string().nullable(),
  name: z.string().nullable(),
});

export const Invite = z.object({
  id: z.string(),
  email: z.string(),
  role: OrgRole,
  invitedBy: z.string(),
  expiresAt: z.string(),
  createdAt: z.string(),
});

export const CurrentOrg = z.object({ org: Org, role: OrgRole }).nullable();

/** What a link's holder may learn about an invite: its state, the organization's name and the role. */
export const InviteInfo = z
  .object({
    state: z.enum(['pending', 'expired', 'revoked', 'accepted']),
    orgName: z.string(),
    role: OrgRole,
  })
  .nullable();

export const CreateOrg = z.object({ name: z.string().trim().min(1).max(120) });
export const UpdateOrg = CreateOrg;
export const UpdateMemberRole = z.object({ role: OrgRole });
export const CreateInvite = z.object({
  email: z.string().trim().email().max(255),
  role: OrgRole.default('member'),
});
export const AcceptInvite = z.object({ token: z.string().min(1).max(64) });

const InviteLookup = z.object({ token: z.string().min(1).max(64) });
const OrgParams = z.object({ id: z.string() });
const MemberParams = z.object({ id: z.string(), userId: z.string() });
const InviteParams = z.object({ id: z.string(), inviteId: z.string() });

export const contract = defineContract({
  module: 'tenancy',
  routes: {
    listOrgs: { method: 'GET', path: '/orgs', response: z.array(OrgWithRole) },
    createOrg: { method: 'POST', path: '/orgs', body: CreateOrg, response: Org },
    getOrg: {
      method: 'GET',
      path: '/orgs/:id',
      params: OrgParams,
      response: Org,
      permission: 'org:read',
    },
    updateOrg: {
      method: 'PATCH',
      path: '/orgs/:id',
      params: OrgParams,
      body: UpdateOrg,
      response: Org,
      permission: 'org:manage',
    },
    listMembers: {
      method: 'GET',
      path: '/orgs/:id/members',
      params: OrgParams,
      response: z.array(Member),
      permission: 'org:read',
    },
    updateMemberRole: {
      method: 'PATCH',
      path: '/orgs/:id/members/:userId',
      params: MemberParams,
      body: UpdateMemberRole,
      response: Member,
      permission: 'org:manage',
    },
    // No `permission` here on purpose: a member may always remove themself, so the server
    // checks `org:manage` itself unless the caller is removing their own membership.
    removeMember: {
      method: 'DELETE',
      path: '/orgs/:id/members/:userId',
      params: MemberParams,
    },
    listInvites: {
      method: 'GET',
      path: '/orgs/:id/invites',
      params: OrgParams,
      response: z.array(Invite),
      permission: 'org:invite',
    },
    createInvite: {
      method: 'POST',
      path: '/orgs/:id/invites',
      params: OrgParams,
      body: CreateInvite,
      response: Invite,
      permission: 'org:invite',
    },
    revokeInvite: {
      method: 'DELETE',
      path: '/orgs/:id/invites/:inviteId',
      params: InviteParams,
      permission: 'org:invite',
    },
    // Null for a token that names no invite, so the answer never confirms a guess.
    lookupInvite: {
      method: 'GET',
      path: '/invites/lookup',
      query: InviteLookup,
      response: InviteInfo,
    },
    acceptInvite: {
      method: 'POST',
      path: '/invites/accept',
      body: AcceptInvite,
      response: Org,
    },
    current: { method: 'GET', path: '/current', response: CurrentOrg },
  },
  events: {
    'tenancy.org.created': z.object({ orgId: z.string(), createdBy: z.string() }),
    'tenancy.org.updated': z.object({ orgId: z.string(), name: z.string(), updatedBy: z.string() }),
    'tenancy.member.added': z.object({ orgId: z.string(), userId: z.string(), role: OrgRole }),
    'tenancy.member.removed': z.object({ orgId: z.string(), userId: z.string() }),
  },
});

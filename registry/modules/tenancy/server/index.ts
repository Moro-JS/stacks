import {
  badRequest,
  conflict,
  defineModule,
  forbidden,
  notFound,
  type RouteHandlers,
  type StackRequest,
  type TenantCapability,
  type TenantContext,
} from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { contract } from '../contract/index.js';
import * as svc from './service.js';

type Handlers = RouteHandlers<typeof contract>;

const ORG_PATH = /^\/api\/tenancy\/orgs\/([^/?#]+)/;
// Ids are varchar(36); anything longer cannot name an organisation.
const MAX_ID = 36;
// A browser cannot send a header on a page navigation, so it names its organisation in a cookie.
const ORG_COOKIE = 'stack_org';

const iso = (d: Date): string => d.toISOString();

const toOrg = (org: svc.Org) => ({
  id: org.id,
  name: org.name,
  slug: org.slug,
  personal: org.personalFor !== null,
  createdAt: iso(org.createdAt),
});

const toInvite = (invite: svc.Invite) => ({
  id: invite.id,
  email: invite.email,
  role: invite.role,
  invitedBy: invite.invitedBy,
  expiresAt: iso(invite.expiresAt),
  createdAt: iso(invite.createdAt),
});

/** The one place the service's typed errors become the kit's HTTP errors. */
function toHttpError(error: unknown): unknown {
  if (!(error instanceof svc.TenancyError)) return error;
  switch (error.code) {
    case 'NOT_FOUND':
    case 'INVITE_NOT_FOUND':
      return notFound(error.message);
    case 'LAST_OWNER':
      return conflict(error.message, { code: 'last_owner' });
    case 'INVITE_ACCEPTED':
      return conflict(error.message, { code: 'invite_accepted' });
    case 'SLUG_UNAVAILABLE':
      return conflict(error.message, { code: 'slug_unavailable' });
    case 'PERSONAL_ORG':
      return conflict(error.message, { code: 'personal_org' });
    case 'INVITE_REVOKED':
      return conflict(error.message, { code: 'invite_revoked' });
    case 'INVITE_EXPIRED':
      return badRequest(error.message, { code: 'invite_expired' });
  }
}

function withHttpErrors(handlers: Handlers): Handlers {
  const wrapped: Record<string, (input: unknown) => Promise<unknown>> = {};
  for (const [name, handler] of Object.entries(handlers)) {
    wrapped[name] = async input => {
      try {
        return await (handler as (input: unknown) => unknown)(input);
      } catch (error) {
        throw toHttpError(error);
      }
    };
  }
  return wrapped as unknown as Handlers;
}

function headerValue(req: StackRequest, name: string): string | undefined {
  const raw = req.headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** The organisation a `/api/tenancy/orgs/:id…` URL is about, if the URL is one. */
function orgInPath(req: StackRequest): string | undefined {
  const url = String(req.path ?? req.url ?? '');
  const match = ORG_PATH.exec(url);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/** The organisation the browser last chose, from the `stack_org` cookie. */
function orgInCookie(req: StackRequest): string | undefined {
  const raw = req.headers?.cookie;
  const header = Array.isArray(raw) ? raw.join('; ') : raw;
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== ORG_COOKIE) continue;
    let value = part.slice(eq + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // Use the raw text; it will not match an organisation.
    }
    return value !== '' ? value : undefined;
  }
  return undefined;
}

function userCreatedPayload(
  payload: unknown
): { userId: string; email: string; name: string | null } | null {
  const p = payload as { userId?: unknown; email?: unknown; name?: unknown } | null;
  if (!p || typeof p.userId !== 'string' || typeof p.email !== 'string') return null;
  return { userId: p.userId, email: p.email, name: typeof p.name === 'string' ? p.name : null };
}

const personalOrgName = (user: { email: string; name: string | null }): string =>
  (user.name?.trim() || user.email.split('@')[0] || 'Personal').slice(0, 120);

export default defineModule({
  manifest,
  setup(ctx) {
    const identity = ctx.use('identity');
    const events = ctx.use('events');
    const queue = ctx.use('queue');
    const db = ctx.db;

    const ttlHours = Number(ctx.env.TENANCY_INVITE_TTL_HOURS);
    const inviteTtlHours = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours : 72;
    const appUrl = (ctx.env.APP_URL ?? '').replace(/\/+$/, '');

    // The organisation each request is for, remembered for the life of the request. Keyed by the
    // request so no other module's view of it changes.
    const resolved = new WeakMap<object, TenantContext | null>();

    const tenant: TenantCapability = {
      get: req => resolved.get(req) ?? null,
      // One query; a non-member and a missing org are both null.
      async roleIn(userId, orgId) {
        if (userId.length > MAX_ID || orgId.length > MAX_ID) return null;
        return (await svc.getMembership(db, orgId, userId))?.role ?? null;
      },
      require(req) {
        const current = resolved.get(req) ?? null;
        if (!current) throw forbidden();
        return current;
      },
    };
    ctx.provide('tenant', tenant);

    const emitOrgCreated: svc.InTx<svc.Org> = (tx, org) =>
      events.emit(tx, 'tenancy.org.created', { orgId: org.id, createdBy: org.createdBy });

    const ensurePersonal = (user: { id: string; email: string; name: string | null }) =>
      svc.ensurePersonalOrg(db, { userId: user.id, name: personalOrgName(user) }, emitOrgCreated);

    async function resolveTenant(req: StackRequest): Promise<TenantContext | null> {
      const { user } = identity.get(req);
      if (!user) return null;

      // A path naming an org wins over the header: the permission of `/orgs/:id/…` must be
      // judged against that org, whatever org the caller says they are working in.
      const wanted = orgInPath(req) ?? headerValue(req, 'x-org-id');
      if (wanted !== undefined) {
        if (wanted.length > MAX_ID) return null;
        const membership = await svc.getMembership(db, wanted, user.id);
        return membership ? { orgId: membership.orgId, role: membership.role } : null;
      }

      // The cookie is a preference, not a claim: one that names an organisation the caller is not
      // in (left, removed, forged) is ignored, so a stale cookie never breaks the session.
      const preferred = orgInCookie(req);
      if (preferred !== undefined && preferred.length <= MAX_ID) {
        const membership = await svc.getMembership(db, preferred, user.id);
        if (membership) return { orgId: membership.orgId, role: membership.role };
      }

      // The sign-up event can be lost, so first use is the fallback; both paths are idempotent.
      const org = (await svc.findPersonalOrg(db, user.id)) ?? (await ensurePersonal(user));
      const membership = await svc.getMembership(db, org.id, user.id);
      return membership ? { orgId: membership.orgId, role: membership.role } : null;
    }

    ctx.middleware((req, _res, next) => {
      resolveTenant(req).then(
        found => {
          resolved.set(req, found);
          next();
        },
        error => {
          // No tenant is the safe answer: permissions then fall back to the user-level role.
          ctx.log.error('Could not resolve the request organisation', error);
          resolved.set(req, null);
          next();
        }
      );
    });

    // The caller's role in the org of the URL; only an owner may touch the owner role.
    const requireOwnerOf = (req: StackRequest): void => {
      if (tenant.get(req)?.role !== 'owner') {
        throw forbidden('Only an owner can grant, change or remove the owner role');
      }
    };

    const handlers: Handlers = {
      async listOrgs({ req }) {
        const { user } = identity.require(req);
        const list = await svc.listOrgsForUser(db, user.id);
        return list.map(org => ({ ...toOrg(org), role: org.role }));
      },

      async createOrg({ req, body }) {
        const { user } = identity.require(req);
        return toOrg(
          await svc.createOrg(db, { name: body.name, createdBy: user.id }, emitOrgCreated)
        );
      },

      async getOrg({ params }) {
        const org = await svc.getOrg(db, params.id);
        if (!org) throw notFound('Organisation not found');
        return toOrg(org);
      },

      async updateOrg({ req, params, body }) {
        const { user } = identity.require(req);
        const org = await svc.updateOrg(db, { orgId: params.id, name: body.name }, (tx, updated) =>
          events.emit(tx, 'tenancy.org.updated', {
            orgId: updated.id,
            name: updated.name,
            updatedBy: user.id,
          })
        );
        return toOrg(org);
      },

      async listMembers({ params }) {
        const members = await svc.listMembers(db, params.id);
        const users = await identity.getUsers(members.map(m => m.userId));
        const byId = new Map(users.map(u => [u.id, u]));
        return members.map(m => ({
          userId: m.userId,
          role: m.role,
          email: byId.get(m.userId)?.email ?? null,
          name: byId.get(m.userId)?.name ?? null,
        }));
      },

      async updateMemberRole({ req, params, body }) {
        const current = await svc.getMembership(db, params.id, params.userId);
        if (!current) throw notFound('Not a member of this organisation');
        if (body.role === 'owner' || current.role === 'owner') requireOwnerOf(req);
        const updated = await svc.updateMemberRole(db, {
          orgId: params.id,
          userId: params.userId,
          role: body.role,
        });
        const [user] = await identity.getUsers([updated.userId]);
        return {
          userId: updated.userId,
          role: updated.role,
          email: user?.email ?? null,
          name: user?.name ?? null,
        };
      },

      async removeMember({ req, params }) {
        const { user } = identity.require(req);
        const self = params.userId === user.id;
        // Leaving needs only membership; removing someone else needs `org:manage` in this org.
        if (!(self && tenant.get(req)?.orgId === params.id)) {
          await ctx.authorize(req, 'org:manage');
          const target = await svc.getMembership(db, params.id, params.userId);
          if (target?.role === 'owner') requireOwnerOf(req);
        }
        await svc.removeMember(db, { orgId: params.id, userId: params.userId }, (tx, member) =>
          events.emit(tx, 'tenancy.member.removed', { orgId: member.orgId, userId: member.userId })
        );
      },

      async listInvites({ params }) {
        return (await svc.listInvitesForOrg(db, params.id)).map(toInvite);
      },

      async createInvite({ req, params, body }) {
        const { user } = identity.require(req);
        if (body.role === 'owner') requireOwnerOf(req);
        const invite = await svc.createInvite(
          db,
          {
            orgId: params.id,
            email: body.email,
            role: body.role,
            invitedBy: user.id,
            ttlHours: inviteTtlHours,
          },
          async (tx, created) => {
            await queue.enqueue(
              'tenancy.send-invite',
              { inviteId: created.id },
              { tx, dedupeKey: `tenancy.send-invite:${created.id}` }
            );
          }
        );
        return toInvite(invite);
      },

      async revokeInvite({ params }) {
        await svc.revokeInvite(db, { orgId: params.id, inviteId: params.inviteId });
      },

      async lookupInvite({ query }) {
        return svc.lookupInvite(db, query.token);
      },

      async acceptInvite({ req, body }) {
        const { user } = identity.require(req);
        const member = await svc.acceptInvite(
          db,
          { token: body.token, userId: user.id },
          async (tx, accepted) => {
            if (!accepted.added) return;
            await events.emit(tx, 'tenancy.member.added', {
              orgId: accepted.member.orgId,
              userId: accepted.member.userId,
              role: accepted.member.role,
            });
          }
        );
        const org = await svc.getOrg(db, member.orgId);
        if (!org) throw notFound('Organisation not found');
        return toOrg(org);
      },

      async current({ req }) {
        const found = tenant.get(req);
        if (!found) return null;
        const org = await svc.getOrg(db, found.orgId);
        return org ? { org: toOrg(org), role: found.role as svc.OrgRole } : null;
      },
    };

    ctx.routes(contract, withHttpErrors(handlers));

    // Tenancy knows the event name and its payload, never the module that emits it.
    ctx.on('auth.user.created', async event => {
      const user = userCreatedPayload(event.payload);
      if (!user) {
        ctx.log.warn('Ignoring auth.user.created with an unusable payload');
        return;
      }
      await svc.ensurePersonalOrg(
        db,
        { userId: user.userId, name: personalOrgName(user) },
        emitOrgCreated
      );
    });

    const mailer = ctx.maybe('mailer');
    ctx.worker('tenancy.send-invite', async job => {
      const { inviteId } = job.payload as { inviteId: string };
      const invite = await svc.getInvite(db, inviteId);
      // Revoked, accepted or expired since it was queued: nothing left to send.
      if (
        !invite ||
        invite.acceptedAt ||
        invite.revokedAt ||
        invite.expiresAt.getTime() <= Date.now()
      )
        return;
      const org = await svc.getOrg(db, invite.orgId);
      if (!org) return;
      const link = `${appUrl}/invites/accept?token=${encodeURIComponent(invite.token)}`;
      if (!mailer) {
        ctx.log.info(`Invite for ${invite.email} to join "${org.name}": ${link}`);
        return;
      }
      const inviter = await identity.getUser(invite.invitedBy);
      const by = inviter?.name ?? inviter?.email;
      await mailer.send({
        to: invite.email,
        subject: `You have been invited to join ${org.name}`,
        text: `${by ? `${by} has invited` : 'You have been invited'} you to join ${org.name} as ${invite.role}.\n\nAccept the invitation: ${link}\n\nThe link is valid until ${iso(invite.expiresAt)}.`,
      });
    });

    ctx.job('tenancy.expire-invites', { every: '1h' }, async () => {
      const removed = await svc.deleteExpiredInvites(db);
      if (removed > 0) ctx.log.info(`Removed ${removed} expired invites`);
    });
  },
});

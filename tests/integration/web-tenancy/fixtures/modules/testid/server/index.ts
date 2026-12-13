import {
  defineModule,
  unauthenticated,
  type Identity,
  type IdentityUser,
  type StackRequest,
} from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };

// The cookie is `test_user=<id>|<email>|<name>|<role>`. Anyone can forge it: this module exists
// only so a proof can sign in, and must never be installed in a real project.
function read(req: StackRequest): { id: string; email: string; name: string; role: string } | null {
  const raw = String(req.headers.cookie ?? '');
  const match = /(?:^|;\s*)test_user=([^;]+)/.exec(raw);
  if (!match) return null;
  const [id, email, name, role] = decodeURIComponent(match[1]).split('|');
  return id && email ? { id, email, name: name ?? '', role: role || 'user' } : null;
}

// There is no user table, so the directory is every user this process has seen sign in; that is
// enough for member lists, because a member has made at least one request to join.
const seen = new Map<string, IdentityUser>();

function identityOf(req: StackRequest): Identity {
  const who = read(req);
  if (!who) return { isAuthenticated: false, user: null };
  const user = { id: who.id, email: who.email, name: who.name || null };
  seen.set(user.id, user);
  return { isAuthenticated: true, user };
}

export default defineModule({
  manifest,
  setup(ctx) {
    ctx.provide('identity', {
      get: identityOf,
      require(req) {
        const who = identityOf(req);
        if (!who.isAuthenticated || !who.user) throw unauthenticated();
        return { isAuthenticated: true, user: who.user };
      },
      getUser: async id => seen.get(id) ?? null,
      getUsers: async ids => ids.flatMap(id => seen.get(id) ?? []),
      getRole: req => read(req)?.role ?? null,
    });
  },
});

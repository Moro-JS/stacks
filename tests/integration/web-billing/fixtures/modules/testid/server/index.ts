import {
  defineModule,
  unauthenticated,
  type Identity,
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

function identityOf(req: StackRequest): Identity {
  const who = read(req);
  return who
    ? { isAuthenticated: true, user: { id: who.id, email: who.email, name: who.name || null } }
    : { isAuthenticated: false, user: null };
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
      getUser: async id => null,
      getUsers: async ids => [],
      getRole: req => read(req)?.role ?? null,
    });
  },
});

import {
  defineModule,
  unauthenticated,
  type Identity,
  type StackRequest,
} from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };

// The cookie is `test_user=<id>|<email>|<name>|<role>`. Anyone can forge it: this module exists
// only so a proof can sign in, and must never be installed in a real project.
function read(
  headers: Record<string, unknown>
): { id: string; email: string; name: string } | null {
  const raw = String(headers.cookie ?? '');
  const match = /(?:^|;\s*)test_user=([^;]+)/.exec(raw);
  if (!match) return null;
  const [id, email, name] = decodeURIComponent(match[1]).split('|');
  return id && email ? { id, email, name: name ?? '' } : null;
}

function identityOf(headers: Record<string, unknown>): Identity {
  const who = read(headers);
  return who
    ? { isAuthenticated: true, user: { id: who.id, email: who.email, name: who.name || null } }
    : { isAuthenticated: false, user: null };
}

export default defineModule({
  manifest,
  setup(ctx) {
    ctx.provide('identity', {
      get: (req: StackRequest) => identityOf(req.headers),
      require(req) {
        const who = identityOf(req.headers);
        if (!who.isAuthenticated || !who.user) throw unauthenticated();
        return { isAuthenticated: true, user: who.user };
      },
      // What realtime asks for at a WebSocket handshake, which has headers and no request.
      authenticate: async headers => identityOf(headers),
      getUser: async () => null,
      getUsers: async () => [],
    });
  },
});

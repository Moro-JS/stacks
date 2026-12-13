import { defineModule, forbidden, type StackRequest, type TenantContext } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };

// The cookie is `test_org=<orgId>|<role>`. Anyone can forge it: this module stands in for the
// tenancy module in a proof and must never be installed in a real project.
function read(req: StackRequest): TenantContext | null {
  const raw = String(req.headers.cookie ?? '');
  const match = /(?:^|;\s*)test_org=([^;]+)/.exec(raw);
  if (!match) return null;
  const [orgId, role] = decodeURIComponent(match[1]).split('|');
  return orgId && role ? { orgId, role } : null;
}

export default defineModule({
  manifest,
  setup(ctx) {
    ctx.provide('tenant', {
      get: read,
      require(req) {
        const current = read(req);
        if (!current) throw forbidden();
        return current;
      },
    });
  },
});

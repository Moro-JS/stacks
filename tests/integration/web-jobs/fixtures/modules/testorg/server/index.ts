import { defineModule, forbidden, type StackRequest } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };

// The cookie is `test_org=<role>`: the caller's role in one fixed organisation. Anyone can forge
// it, so this module exists only for the proof and must never be installed in a real project.
const ORG = 'org-fixture';

function read(req: StackRequest): { orgId: string; role: string } | null {
  const match = /(?:^|;\s*)test_org=([^;]+)/.exec(String(req.headers.cookie ?? ''));
  return match ? { orgId: ORG, role: decodeURIComponent(match[1]) } : null;
}

export default defineModule({
  manifest,
  setup(ctx) {
    ctx.provide('tenant', {
      get: read,
      require(req: StackRequest) {
        const found = read(req);
        if (!found) throw forbidden();
        return found;
      },
    });
  },
});

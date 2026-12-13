// Which role holds which permission. Modules declare the permissions they check and suggest
// sensible grants (`./roles.gen.ts`, rewritten whenever a module is added or removed). This file
// is yours: layer your own choices on top.
//
//   { member: ['billing:read'] }                    adds to what a role already has
//   { member: { replace: ['org:read'] } }           replaces everything the role had
//   { support: ['org:read', 'jobs:read'] }          a role of your own
//
// '*' grants every permission.
import { defineRoles } from '@morojs/stacks/kit';
import { moduleRoles } from './roles.gen.js';

export const roles = defineRoles(moduleRoles, {
  owner: ['*'],
});

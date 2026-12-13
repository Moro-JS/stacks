# The web shell

The web app (`apps/web`, Next.js App Router) is a shell: layouts, navigation, settings and a few named extension points. Feature UI lives in modules' `web/` packages and plugs into the shell without anyone editing `apps/web`.

Three pieces:

| Piece | Where | Owned by |
|---|---|---|
| Shell runtime | `@morojs/stacks/web` (plain TypeScript) and `@morojs/stacks/web/react` (React bindings) | the platform, versioned |
| Shell UI | `apps/web/app/**` layouts and `packages/ui` primitives | the project, as source |
| Module UI | `modules/<name>/web/**` | the module, as source |

The split follows the rule used everywhere else: logic that must be right is versioned code; anything a team will want to restyle is source they own.

## What a module's web package contains

```
modules/<name>/web/
├─ register.ts          default export: defineWebModule({ … })
├─ pages/*.tsx          page components; the host app re-exports them
├─ components/*.tsx
└─ messages/en.json     { "<name>.<key>": "text" }
```

```ts
// modules/tenancy/web/register.ts
import { defineWebModule } from '@morojs/stacks/web';

export default defineWebModule({
  name: 'tenancy',
  nav: [{ id: 'orgs', label: 'tenancy.nav.orgs', href: '/orgs', icon: 'building', order: 20 }],
  settings: [
    { id: 'members', label: 'tenancy.settings.members', href: '/settings/members', scope: 'org', permission: 'org:read' },
  ],
  fills: [
    { slot: 'shell.header', id: 'org-switcher', component: () => import('./components/org-switcher') },
  ],
  messages: { en: () => import('./messages/en.json') },
});
```

| Field | Meaning |
|---|---|
| `name` | the module name; must match the manifest |
| `nav` | items for the main navigation: `id`, `label` (a message key), `href`, optional `icon`, `order`, `permission` |
| `settings` | panels listed on the settings page: `id`, `label`, `href`, `scope` (`user`, `org` or `auto`), optional `permission`, `order` |
| `fills` | components placed into named slots: `slot`, `id`, `component` (a lazy import), optional `order`, `permission` |
| `messages` | one lazy import per locale |
| `signInPath` | set by the module that provides identity: where signed-out visitors are sent |

An item with a `permission` is shown only to callers who hold it. This is presentation only. The api enforces the permission on every request regardless.

`web/` may import its own contract package, `@stack/ui`, `@morojs/stacks/web`, `@morojs/client`, React and Next. It cannot import any server package: it is not a dependency, so it does not resolve.

## Pages and layouts

Pages are declared in the manifest, and `gen` writes a one-line page file for each:

```json
"web": {
  "next": {
    "register": "./web/register.ts",
    "routes": {
      "/orgs": "./web/pages/orgs.tsx",
      "/login": { "page": "./web/pages/login.tsx", "layout": "auth" }
    }
  }
}
```

A route is a page file, or an object with `page` and `layout`. The layout is one of:

| Layout | For | Route group |
|---|---|---|
| `app` (default) | signed-in pages inside the navigation frame | `app/(app)/(modules)/…` |
| `auth` | sign-in, sign-up, password reset: a centred card, no navigation | `app/(auth)/(modules)/…` |
| `bare` | anything that supplies its whole page | `app/(bare)/(modules)/…` |

The three `(modules)` folders are owned by `gen`. Everything else under `apps/web/app` is the project's.

The `app` layout is a server component. It reads the session from the api, and when nobody is signed in and a module declares `signInPath`, it redirects there with a `next` parameter. With no identity module installed, the shell renders without a user.

## The session

The kit serves `GET /api/stack/session`:

```json
{
  "user": { "id": "…", "email": "…", "name": "…" },
  "org": { "id": "…", "role": "owner" },
  "permissions": ["*"]
}
```

`user` and `org` are `null` when absent. `permissions` is the caller's role resolved through the project's role map, exactly as `authorize` resolves it. The shell uses it to decide what to show.

## Slots

A slot is a named place where other modules may add UI.

```tsx
import { Slot } from '@morojs/stacks/web/react';

<Slot name="billing.plan-footer" />
```

- The shell defines `shell.header`, `shell.user-menu`, `shell.sidebar-footer` and `dashboard.cards`.
- A module defines its own as `<module>.<name>` simply by rendering `<Slot>` in one of its pages.
- Fills render in `order`, then by module name. A fill whose `permission` the caller lacks is skipped.
- A slot with no fills renders nothing.
- `Slot` is for server components. Client components use `ClientSlot` from the same package.

Slots are how one module extends another's pages, or the shell, without importing it: billing shows the current plan on the dashboard by filling `dashboard.cards`, and tenancy puts the organisation switcher in `shell.header`.

## Settings

`/settings` is a shell page with a side list built from every module's `settings`, grouped as personal (`scope: 'user'`) and organisation (`scope: 'org'`, shown only when the request is for an organisation). A panel with `scope: 'auto'` goes in the organisation group when the session has an organisation and in the personal group otherwise, for features such as billing that belong to the organisation when tenancy is installed and to the user when it is not. Each panel is an ordinary module page, usually under `/settings/…`.

The side list is drawn by the app layout for any path under `/settings`, not by a nested settings layout, because module pages are generated into their own route group and a layout in the shell's settings folder would not wrap them.

## Notes for module authors

- A component that uses a shell hook or an interactive primitive needs `'use client'`.
- Tailwind only scans what it is told to: the project's stylesheet lists `packages/ui` and `modules` as sources, so classes used in module files are generated.
- The text of items a caller may not see is left out of the page, so a hidden nav label cannot be read from the page source.
- The server helpers (`getT`, `getSession`, `serverClientOptions`, `Slot`) work in any server render, including a page reached by clicking a link. A module calls nothing first.
- Layouts do not run again on a client-side navigation within one layout group, so the sign-in redirect and the navigation frame are decided on a full request, on `router.refresh()`, or when moving between layout groups. After changing the session or the organisation, call `router.refresh()`.
- The navigation frame refreshes itself when the tab regains focus (at most once every 30 seconds) and when a settings page is opened by a link, so a role changed by someone else shows without a reload.

## How request state is kept

Next.js renders only the segments that changed on a client-side navigation, in a new server request in which the root layout never runs. Shell state therefore cannot be set up by a layout. The project registers a factory once, when its code loads (`registerShellState` in `apps/web/src/request.ts`), and the runtime builds the session, locale and messages on first use in each request, inside React's per-request cache. Nothing is kept between requests, so one visitor can never be shown another's session. The registration is shared by every copy of the runtime in the process, so a dependency tree that installs the package twice still works.

## Colour scheme

The user menu offers system, light and dark. The choice is a cookie, read on the server and set on the document before first paint, so there is no flash. Colours are CSS variables with light and dark values in one stylesheet.

## Text

All module UI text is a message key. Nothing is hard-coded, so a project can translate or reword any module without touching its source.

- Keys are `<module>.<key>`. The shell's own keys start with `shell.`.
- `useT()` in client components and `getT()` in server components return `t(key, values?)`. Values are interpolated as `{name}`.
- The locale comes from a `locale` cookie, then the `Accept-Language` header, then `en`.
- A project overrides or adds text in `apps/web/messages/<locale>.json`, which wins over module messages.
- A missing key renders the key itself and warns in development.

## Calling the api

A module cannot import files from the project, so it builds its own typed client from its own contract:

```ts
// a module's server component
import { createServerClient } from '@morojs/client/http';
import { serverClientOptions } from '@morojs/stacks/web/react';
import { contract } from '@modules/tenancy-contract';

const api = createServerClient({ tenancy: contract }, await serverClientOptions());
const orgs = await api.tenancy.listOrgs();   // forwards the request's cookie over the in-cluster address

// a module's client component
const api = createClient({ tenancy: contract }, { baseUrl: '/api' });   // same-origin, sends cookies
```

A page that needs data fetches it on the server. Client components use the browser client for actions and then refresh the server data.

During a server render, a 401 from an api call made with `serverClientOptions()` becomes a redirect to the sign-in path (with `next` set to the requested page) when a module declares one. A module page therefore needs no code for a signed-out visitor or an expired session. 403 and all other statuses reach the page as an `ApiError`, and browser clients are unaffected.

The project's own pages can use every installed contract at once: `gen` writes `apps/web/src/contracts.gen.ts`, and the template wraps it as `serverApi()` (in `src/api.ts`) and `useApi()` (in `src/api-client.ts`).

## UI primitives (`packages/ui`)

`@stack/ui` is source in the project, in the shadcn style: Tailwind CSS 4 and accessible primitives. Module UI uses only these components, so a project restyles every module by editing one package.

First set: `Button`, `Input`, `Label`, `Textarea`, `Select`, `Checkbox`, `Card`, `Dialog`, `DropdownMenu`, `Tabs`, `Table`, `Badge`, `Avatar`, `Alert`, `Skeleton`, `EmptyState`, `PageHeader`, `FormField`, `Toaster`, and `cn`.

Colours, radii and fonts are CSS variables in one file, with light and dark values.

## What `gen` writes for the web app

| File | Content |
|---|---|
| `apps/web/src/modules.gen.ts` | every installed module's `register` default export |
| `apps/web/src/contracts.gen.ts` | every installed module's contract |
| `apps/web/modules.gen.mjs` | `transpilePackages` for `next.config.mjs` |
| `apps/web/app/(app|auth|bare)/(modules)/**/page.tsx` | one-line re-exports of module pages |

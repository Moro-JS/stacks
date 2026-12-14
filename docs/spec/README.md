# Stacks specification

These documents define the contract between the kit, the CLI, the registry and every module. Code follows them; when code and spec disagree, one of them is a bug.

| Document | Defines |
|---|---|
| [module-manifest.md](module-manifest.md) | A module's folder layout, `module.json` and naming rules |
| [tables.md](tables.md) | Dialect-neutral table definitions and the generated `@stack/db` package |
| [kit.md](kit.md) | The runtime that loads modules into a MoroJS process |
| [capabilities.md](capabilities.md) | The capabilities modules provide and require, including identity and authorization |
| [events-and-jobs.md](events-and-jobs.md) | The jobs table, queues, cross-module events and scheduled jobs |
| [contract.md](contract.md) | The API contract shared by a module's server and web code, and the typed client |
| [lockfile-and-registry.md](lockfile-and-registry.md) | `moro.stack.json`, `moro.lock.json` and the registry file format |
| [cli.md](cli.md) | The commands, what `gen` writes, the base project template, `pack` and `update` |
| [deploy-units.md](deploy-units.md) | The processes a project runs and how they map to compose and Kubernetes |
| [web-shell.md](web-shell.md) | The web app's shell: navigation, settings, slots, pages and text |
| [modules.md](modules.md) | Every first-party module, provider and starter, with its title and one line |
| [realtime.md](realtime.md) | Rooms, connecting, delivery and scaling of the realtime module |

## Vocabulary

- **Kit:** the runtime in `@morojs/stacks` that loads modules into a MoroJS app.
- **Module:** a folder under `modules/` holding one feature or one provider, described by `module.json`.
- **Feature module:** adds functionality (auth, tenancy, billing).
- **Provider:** fills one slot with one implementation (a database, a queue, a mail transport).
- **Capability:** a named, typed service a module can provide or require (`identity`, `tenant`, `mailer`).
- **Stack:** a saved selection of a database, providers and modules.
- **Host apps:** `apps/api` (MoroJS) and `apps/web` (Next.js). They contain no feature code.

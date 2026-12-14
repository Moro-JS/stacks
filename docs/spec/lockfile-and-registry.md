# Project files and the registry

## `moro.stack.json`: what the project chose

Written by `create`, changed by `add` and `remove`, and safe to edit by hand.

```json
{
  "name": "my-app",
  "stacks": "1.0.0",
  "packageManager": "pnpm",
  "database": "postgres",
  "providers": {
    "db": "db-postgres",
    "queue": "queue-db",
    "mailer": "mail-console",
    "cache": "cache-memory"
  },
  "modules": ["auth", "tenancy"],
  "registries": { "default": "https://morojs.com/r" }
}
```

`gen`, `dev`, `doctor` and the deploy generators read only this file and the installed modules' manifests.

## `moro.lock.json`: what was installed

Written by the CLI only.

```json
{
  "lockfileVersion": 1,
  "modules": {
    "tenancy": {
      "version": "1.0.0",
      "source": { "type": "registry", "registry": "default" },
      "integrity": "sha256-…",
      "files": {
        "module.json": "sha256-…",
        "server/tables.ts": "sha256-…"
      }
    }
  }
}
```

- `source.type` is `registry`, `url` or `path` (another project's `modules/<name>` folder, recorded relative to the project root so the lockfile works on every machine).
- A module's tests are source and are part of what is installed and hashed.
- `files` holds the hash of every file as installed. Hashes are SHA-256 over the content with line endings normalized to LF.
- Generated files (`packages/db`, `modules.gen.ts`, web route stubs) are never listed.

The lockfile is what makes owned source manageable:

| Command | Uses the lockfile to |
|---|---|
| `status` | list files changed, added or deleted since install |
| `diff` | show your changes against the installed version, or the installed version against a newer one |
| `update` | three-way merge: installed version (fetched by version from the source) as the base, your files, and the new version |
| `pack` | nothing in a project; it checks a module and adds a version to a registry folder (see cli.md) |
| `doctor` | detect a module folder that does not match any recorded install |

## Installing

`add <module>` accepts:

- a name, resolved against the registries in `moro.stack.json`
- `name@version`
- a URL to a module payload
- a path to a module folder, including one inside another project

In every case the CLI:

1. reads the manifest and checks the kit range, the project's dialect against `databases`, and that no capability ends up with two providers
2. resolves `requires`: when exactly one module in the registry provides a missing capability and supports the dialect, it is installed too (and reported); several candidates or none is an error
3. validates the whole resulting selection before writing anything
4. copies the files into `modules/<name>/`
5. appends new env keys to `.env`, generating secrets, and never changes an existing key
6. updates `moro.stack.json` and `moro.lock.json`
7. runs `gen`, which writes the module package files, the app dependency entries and `.env.example`

`remove <module>` reverses these and refuses when another installed module requires a capability only this one provides.

## The registry

A registry is a folder of static files. Any static host can serve one; the default is `https://morojs.com/r`.

Wherever a registry is named (`moro.stack.json`, `--registry`), it is a URL, a path to a registry folder on disk, or `bundled`: the first-party modules shipped inside the `@morojs/stacks` package, which need no network.

```
/r/index.json
/r/modules/<name>/<version>.json
/r/modules/<name>/latest.json
/r/stacks/<name>.json
/r/schema/module.json            JSON Schema for module.json
/r/schema/stack.json             JSON Schema for moro.stack.json
```

`index.json` lists everything, with enough to browse and resolve without further requests:

```json
{
  "registryVersion": 1,
  "modules": [
    {
      "name": "tenancy",
      "kind": "feature",
      "title": "Organizations & teams",
      "description": "Organizations, memberships and invites.",
      "latest": "1.0.1",
      "versions": ["1.0.0", "1.0.1"],
      "kitRanges": { "1.0.0": "^1.0.0", "1.0.1": "^1.0.0" },
      "provides": ["tenant"],
      "requires": ["db", "identity", "events"],
      "databases": ["postgres", "mysql"],
      "publisher": "morojs"
    }
  ],
  "stacks": [
    { "name": "saas", "title": "SaaS starter", "description": "Auth, organizations, billing and background jobs." }
  ]
}
```

`latest` and `versions` are kept exactly as they were for readers that predate `kitRanges`, which names, per version, the range of `@morojs/stacks` that version needs (its manifest's `stacks`). `registry build` writes it for every version in the registry.

### Reading a registry: unknown keys are ignored

Everything the CLI reads from a registry or from an installed module (the index, stack files, payload envelopes, module manifests in payloads and in `modules/*/module.json`) ignores keys it does not know, and the kit does the same when it loads a module's manifest at boot. Known keys are still validated. A registry may therefore gain fields without breaking a CLI that is already installed. Unknown keys are kept where they are part of a payload, so its integrity still verifies. The strict reading, which rejects an unknown key, exists only where authors work: `pack` and `registry build`, so a mistyped key is caught before it is published. In the code both readings come from one manifest definition (`parseManifest(value, { strict })` in `src/kit/manifest.ts`).

### Which version is installed

When no version is given (`create`, `add <name>`, the members of a stack, a provider added for a required capability, `update` without `--to`) the CLI picks the highest published version whose `stacks` range the running `@morojs/stacks` satisfies, not `latest`. It uses `kitRanges` from the index, and reads the version payloads when an index has none. Stable versions win over prereleases. When a newer version exists that this kit cannot run, the older one is installed and the result carries one line naming the module, the newer version, the range it needs and the upgrade hint, for example:

```
upd@9.0.0 needs @morojs/stacks ^9.0.0 (this is 1.1.0), so 1.1.0 was used; upgrade with "npm install @morojs/stacks@latest" (pnpm: "pnpm add @morojs/stacks@latest").
```

`update` lists such a version as "needs @morojs/stacks <range>" instead of offering it, and `list` shows the version this kit would install and marks the newer one. A version asked for by name (`name@version`, `update --to`) that this kit cannot run is refused with the same reason before anything is written. When no version of a module fits, the error says so and gives the upgrade hint.

A module payload is one JSON file holding the manifest and every file:

```json
{
  "manifest": { … },
  "integrity": "sha256-…",
  "files": [{ "path": "server/tables.ts", "sha256": "…", "content": "…" }]
}
```

- Files are UTF-8 text. Binary assets are not supported in version 1.
- A published version never changes. `update` depends on being able to fetch the exact base it installed.
- `integrity` covers the manifest and all file hashes, and is checked on install.

`pack --out <dir>` adds `modules/<name>/<version>.json` and `latest.json` to a registry folder and updates `index.json`, through the same code as `registry build`. Packing a version that is already there with different content fails.

After an `update`, `files` in the lockfile holds the hashes of the files as the new version ships them, not of the merged result.

A stack file is a saved selection:

```json
{
  "name": "saas",
  "title": "SaaS starter",
  "description": "Auth, organizations, billing and background jobs.",
  "providers": { "queue": "queue-db", "mailer": "mail-console", "cache": "cache-memory" },
  "modules": ["auth", "tenancy", "billing"]
}
```

`title` is optional, one line of at most 40 characters, and is what `list` shows next to the name. The database is not part of a stack. It is chosen at `create` and every module in a stack must support it.

## Trust

A module runs with the full privileges of the api process. For version 1 the default registry carries first-party modules only. The payload format already records `publisher` and `license`, so third-party and paid modules can be added later without a format change.

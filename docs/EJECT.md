# Ejecting a stack

A stack is intentionally a thin, transparent layer — but when you outgrow the preset and want to own the composition outright, **eject** it.

```bash
npx morojs-stacks eject <stack>
# or via the MoroJS CLI:
morojs-cli stack eject <stack>
```

## What it does

Eject copies the stack's `config.ts` and `index.ts` from the installed `@morojs/stacks` package into your project at:

```
src/stacks/<stack>/
  config.ts
  index.ts
```

…rewriting the package‑internal relative imports (`../../runtime/*`, `../../contract/*`, sibling stacks) to the public `@morojs/stacks` surface. The shared runtime helpers (`applySecurity`, `registerHealth`, the guards, …) are *legitimately* reused — they're documented building blocks, not magic — so the ejected stack keeps importing them from `@morojs/stacks`.

It then best‑effort **rewires your app entry**: if `src/index.ts` imports the stack from `@morojs/stacks`, that import is repointed at your now‑local copy:

```diff
- import { saasStack } from '@morojs/stacks';
+ import { saasStack } from './stacks/saas/index.js';
```

## After ejecting

- The stack's `setup` is now in your source. Edit it directly — drop options, inline config, change wiring, add steps.
- Keep `@morojs/stacks` as a dependency (the ejected stack still imports the shared helpers from it). To go fully dependency‑free, copy those helpers in too and repoint the imports — they're small and have no MoroJS‑internal coupling.
- `template.ts` is **not** copied (it's CLI‑only scaffolding, not runtime).

## Why this design

The maintained value of a stack lives in the small, shared runtime helpers and the `setup` composition — both of which are open and ejectable. Eject removes the *indirection* of `app.use(saasStack({…}))` in favour of an owned module you can read top‑to‑bottom, while still standing on the same underlying MoroJS modules. No lock‑in, by construction.

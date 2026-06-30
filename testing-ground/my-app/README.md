# my-app

A [MoroJS](https://morojs.com) application scaffolded with the **api** stack
([`@morojs/stacks`](https://www.npmjs.com/package/@morojs/stacks)).

## Getting started

```bash
npm install
cp .env.example .env   # then fill in any secrets
npm run dev
```

The app boots on http://localhost:3000 (health at `/health`).

## What's wired for you

The `api` runtime preset wires the cross-cutting concerns. Your routes,
modules and schema live in `src/` — they're yours to own and edit.

## Scripts

| Script | Description |
|---|---|
| `npm run dev` | Run in watch mode (tsx) |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run the compiled app |
| `npm test` | Run the example tests |

## Eject

When you outgrow the preset, expand its wiring into your own source:

```bash
npx morojs-stacks eject api
```

This copies the preset's composition into `src/stacks/api/` so you own
it fully — no more magic, same underlying MoroJS modules.

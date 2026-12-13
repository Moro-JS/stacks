# syntax=docker/dockerfile:1
# The server image: api, worker, realtime and migrate run from it (docs/spec/deploy-units.md).
# Build from the repository root:  docker build -f apps/api/Dockerfile -t my-app-server .
# Lines starting with "#pnpm " or "#npm " belong to one package manager; the project's own
# variant is rendered by `create`.
ARG NODE_IMAGE=node:24-alpine

# Only the files that decide what gets installed. The install layer below depends on this
# stage's output, so it is rebuilt when dependencies change and not on every source edit.
FROM ${NODE_IMAGE} AS manifests
WORKDIR /src
COPY . .
RUN find . \( -name package.json -o -name pnpm-workspace.yaml -o -name pnpm-lock.yaml \
      -o -name package-lock.json -o -name .npmrc \) -not -path '*/node_modules/*' \
      -exec sh -c 'mkdir -p "/manifests/$(dirname "$1")" && cp "$1" "/manifests/$1"' _ {} \;

# Bundle the entry files. This installs the workspace, development tools included.
FROM ${NODE_IMAGE} AS build
#pnpm RUN npm install -g pnpm@9
WORKDIR /app
COPY --from=manifests /manifests ./
# Packages linked from local checkouts (`create --link`) are tarballs that `deploy images` copies
# into the build context. Point the manifest at them and resolve afresh, because a lockfile
# records their absolute paths on the machine that made it. Published packages need none of
# this and install from the lockfile as written.
COPY .deploy-vendor* /vendor/
RUN if ls /vendor/*.tgz >/dev/null 2>&1; then \
      sed -i -E 's#file:[^",[:space:]]*/([^/",[:space:]]+\.tgz)#file:/vendor/\1#g' package.json \
      && rm -f pnpm-lock.yaml package-lock.json; fi
#pnpm RUN pnpm install --filter @app/api... \
#pnpm       $(ls /vendor/*.tgz >/dev/null 2>&1 && echo --no-frozen-lockfile || echo --frozen-lockfile)
#npm RUN if ls /vendor/*.tgz >/dev/null 2>&1; then npm install --workspace apps/api; \
#npm     else npm ci --workspace apps/api; fi
COPY . .
# The copy brought the original manifest back; the build reads its overrides.
RUN if ls /vendor/*.tgz >/dev/null 2>&1; then \
      sed -i -E 's#file:[^",[:space:]]*/([^/",[:space:]]+\.tgz)#file:/vendor/\1#g' package.json; fi
#pnpm RUN pnpm --filter @app/api run build
#npm RUN npm run build --workspace apps/api

# Production dependencies: exactly the npm packages the bundle imports (dist/package.json, written
# by the build). Workspace packages are inside the bundle, and the web app and the development
# tools are not here at all. Cached until that list changes.
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app/apps/api
COPY --from=build /app/apps/api/dist/package.json ./package.json
COPY .deploy-vendor* /vendor/
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
# The working directory holds node_modules: MoroJS resolves optional packages (better-auth) from it.
WORKDIR /app/apps/api
COPY --from=prod-deps --chown=node:node /app/apps/api/package.json ./package.json
COPY --from=prod-deps --chown=node:node /app/apps/api/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps/api/dist ./dist
COPY --chown=node:node apps/api/drizzle ./drizzle
USER node
EXPOSE 3000 3001
# api by default; the worker, realtime and migrate units override the command.
CMD ["node", "dist/api.js"]

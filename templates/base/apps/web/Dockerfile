# syntax=docker/dockerfile:1
# The web image: the Next.js standalone server (docs/spec/deploy-units.md).
# Build from the repository root:  docker build -f apps/web/Dockerfile -t my-app-web .
# Lines starting with "#pnpm " or "#npm " belong to one package manager; the project's own
# variant is rendered by `create`.
ARG NODE_IMAGE=node:24-alpine

FROM ${NODE_IMAGE} AS manifests
WORKDIR /src
COPY . .
RUN find . \( -name package.json -o -name pnpm-workspace.yaml -o -name pnpm-lock.yaml \
      -o -name package-lock.json -o -name .npmrc \) -not -path '*/node_modules/*' \
      -exec sh -c 'mkdir -p "/manifests/$(dirname "$1")" && cp "$1" "/manifests/$1"' _ {} \;

FROM ${NODE_IMAGE} AS build
#pnpm RUN npm install -g pnpm@9
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=manifests /manifests ./
# Packages linked from local checkouts (`create --link`); see apps/api/Dockerfile.
COPY .deploy-vendor* /vendor/
RUN if ls /vendor/*.tgz >/dev/null 2>&1; then \
      sed -i -E 's#file:[^",[:space:]]*/([^/",[:space:]]+\.tgz)#file:/vendor/\1#g' package.json \
      && rm -f pnpm-lock.yaml package-lock.json; fi
#pnpm RUN pnpm install --filter @app/web... \
#pnpm       $(ls /vendor/*.tgz >/dev/null 2>&1 && echo --no-frozen-lockfile || echo --frozen-lockfile)
#npm RUN if ls /vendor/*.tgz >/dev/null 2>&1; then npm install --workspace apps/web; \
#npm     else npm ci --workspace apps/web; fi
COPY . .
# next.config.mjs bakes this into the /api/* rewrite. That rewrite only serves local development:
# in a cluster the ingress sends /api/* to the api, so the web pods never see those requests.
# Server rendering reads API_INTERNAL_URL again at run time (src/api-url.ts), so one image runs
# in any cluster.
ARG API_INTERNAL_URL=http://localhost:3000
ENV API_INTERNAL_URL=${API_INTERNAL_URL}
#pnpm RUN pnpm --filter @app/web run build
#npm RUN npm run build --workspace apps/web

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3100 \
    HOSTNAME=0.0.0.0
# The trace root is the repository root, so the server sits at apps/web inside the bundle.
WORKDIR /app/apps/web
COPY --from=build --chown=node:node /app/apps/web/.next/standalone /app
COPY --from=build --chown=node:node /app/apps/web/.next/static ./.next/static
COPY --from=build --chown=node:node /app/apps/web/public* ./public/
USER node
EXPOSE 3100
# The api's in-cluster address (API_INTERNAL_URL) is supplied when the container starts.
CMD ["node", "server.js"]

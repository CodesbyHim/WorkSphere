FROM node:24.23.0-bookworm-slim AS dependencies
WORKDIR /workspace
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY services/api/package.json services/api/

FROM dependencies AS prisma-tooling
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
RUN npm ci --workspace=@worksphere/api --no-audit --no-fund
COPY services/api/prisma.config.ts services/api/
COPY services/api/prisma/ services/api/prisma/

FROM prisma-tooling AS migrate
WORKDIR /workspace/services/api
USER node
ENTRYPOINT ["node", "/workspace/node_modules/prisma/build/index.js"]
CMD ["migrate", "deploy"]

FROM prisma-tooling AS build
COPY services/api/tsconfig*.json services/api/
COPY services/api/src/ services/api/src/
RUN npm run build:api

FROM dependencies AS production-dependencies
RUN npm ci --workspace=@worksphere/api --omit=dev --omit=optional --no-audit --no-fund

FROM node:24.23.0-bookworm-slim AS runtime
# Exact Bookworm security versions; fail rather than silently selecting new versions.
COPY infra/debian-runtime-packages.txt /tmp/debian-runtime-packages.txt
RUN apt-get update \
    && (tr -d '\r' < /tmp/debian-runtime-packages.txt | xargs -r apt-get install -y --no-install-recommends --only-upgrade) \
    && rm -rf /var/lib/apt/lists/* /tmp/debian-runtime-packages.txt
# Application startup uses node directly; keep package-manager tooling out of runtime.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
ENV NODE_ENV=production API_HOST=0.0.0.0 API_PORT=4000
COPY --from=production-dependencies /workspace/node_modules ./node_modules
COPY --from=production-dependencies /workspace/services/api/ ./services/api/
COPY --from=build /workspace/services/api/dist ./services/api/dist
COPY services/api/scripts/container-ready.cjs ./services/api/scripts/container-ready.cjs
COPY services/api/openapi.json ./services/api/openapi.json
USER node
EXPOSE 4000
CMD ["node", "services/api/dist/server.js"]

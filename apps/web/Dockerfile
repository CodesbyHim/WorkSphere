FROM node:24.23.0-bookworm-slim AS build
WORKDIR /workspace
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY services/api/package.json services/api/
RUN npm ci --workspace=@worksphere/web --no-audit --no-fund
COPY apps/web/ apps/web/
ENV NEXT_TELEMETRY_DISABLED=1 WEB_STANDALONE=1
RUN npm run build:web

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
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
COPY --from=build --chown=node:node /workspace/apps/web/.next/standalone/ ./
COPY --from=build --chown=node:node /workspace/apps/web/.next/static/ ./apps/web/.next/static/
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]

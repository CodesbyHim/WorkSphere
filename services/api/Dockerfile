FROM node:24.23.0-bookworm-slim AS dependencies
WORKDIR /workspace
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY services/api/package.json services/api/

FROM dependencies AS build
RUN npm ci --workspace=@worksphere/api --no-audit --no-fund
COPY services/api/tsconfig*.json services/api/
COPY services/api/src/ services/api/src/
RUN npm run build:api

FROM dependencies AS production-dependencies
RUN npm ci --workspace=@worksphere/api --omit=dev --no-audit --no-fund

FROM node:24.23.0-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production API_HOST=0.0.0.0 API_PORT=4000
COPY --from=production-dependencies /workspace/node_modules ./node_modules
COPY --from=production-dependencies /workspace/services/api/ ./services/api/
COPY --from=build /workspace/services/api/dist ./services/api/dist
USER node
EXPOSE 4000
CMD ["node", "services/api/dist/server.js"]

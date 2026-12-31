ARG REDIS_BASE=redis:7.4.12-alpine
FROM ${REDIS_BASE}

RUN apk upgrade --no-cache

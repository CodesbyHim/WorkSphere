ARG POSTGRES_BASE=postgres:17.12-alpine
FROM ${POSTGRES_BASE}

RUN apk upgrade --no-cache \
    && apk add --no-cache 'gosu>=1.19-r6' \
    && rm -f /usr/local/bin/gosu \
    && ln -s /usr/bin/gosu /usr/local/bin/gosu \
    && test "$(command -v gosu)" = /usr/local/bin/gosu \
    && test "$(gosu postgres id -u)" = "$(id -u postgres)"

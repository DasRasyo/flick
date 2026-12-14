# syntax=docker/dockerfile:1
# Flick server: Node 22 app + the pinned gnokey v1.8.0 binary.
#   docker build -t flick-server .
#   docker run --env-file .env -e HOST=0.0.0.0 -p 127.0.0.1:8787:8787 \
#     --stop-timeout 60 --log-opt max-size=10m --log-opt max-file=3 \
#     -v /path/to/keybase:/keys -e GNOKEY_HOME=/keys -v flick-data:/data flick-server
# The keybase must be writable by uid 1000 (node): gnokey takes a leveldb lock file.

# ---- gnokey v1.8.0 from source --------------------------------------------
FROM golang:1.25-bookworm AS gnokey
ARG GNO_VERSION=v1.8.0
# Commit of tag v1.8.0: a moved or re-pointed tag fails the build.
ARG GNO_COMMIT=fc79041f4cd1a7b3ed4b316dc5ac14162eb78730
RUN git clone --depth 1 --branch "${GNO_VERSION}" https://github.com/gnolang/gno.git /src/gno
WORKDIR /src/gno
RUN test "$(git rev-parse HEAD)" = "${GNO_COMMIT}"
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/gnokey ./gno.land/cmd/gnokey

# ---- node build -------------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime ------------------------------------------------------------------
FROM node:22-bookworm-slim
# gnokey uses the system trust store for HTTPS RPC calls.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    GNOKEY_PATH=/usr/local/bin/gnokey \
    DB_PATH=/data/flick.sqlite
COPY --from=gnokey /out/gnokey /usr/local/bin/gnokey
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY THIRD_PARTY_NOTICES.txt /app/THIRD_PARTY_NOTICES.txt
COPY package.json ./
RUN mkdir -p /data /run/flick && chown node:node /data /run/flick && chmod 700 /data /run/flick
USER node
RUN test -s /etc/ssl/certs/ca-certificates.crt && test -r /etc/ssl/certs/ca-certificates.crt
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]

# syntax=docker/dockerfile:1

ARG FFMPEG_IMAGE=mwader/static-ffmpeg@sha256:904fc99df4663cbf4be7c4a3fdc15eb724e39a77ea83ff39773687fc829c6482
FROM ${FFMPEG_IMAGE} AS ffmpeg-source

FROM node:26.13.1-alpine3.24 AS node-runtime

FROM --platform=$BUILDPLATFORM node:26.13.1-alpine3.24 AS builder

RUN --mount=type=cache,target=/root/.npm apk add --no-cache git \
  && npm install -g npm@latest \
  && git config --global url."https://github.com/".insteadOf "ssh://git@github.com/" \
  && git config --global url."https://github.com/".insteadOf "git@github.com:"

WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm_config_allow_git=all npm ci

COPY index.html tsconfig.json vite.config.ts vite.plugins.ts ./
COPY public ./public
COPY src ./src
RUN ./node_modules/.bin/vp build

FROM alpine:3.24 AS runtime

RUN --mount=type=cache,target=/var/cache/apk,sharing=locked \
  apk update \
  && apk add ca-certificates libatomic libstdc++ libgcc \
  && addgroup -g 1000 node \
  && adduser -u 1000 -G node -s /bin/sh -D node

WORKDIR /app

ENV NODE_ENV=production \
  APP_PORT=3000 \
  HOME=/tmp \
  TZ=America/Argentina/Buenos_Aires

COPY --link --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --link --from=ffmpeg-source --chmod=0755 /ffmpeg /usr/local/bin/ffmpeg
COPY --link --from=ffmpeg-source --chmod=0755 /ffprobe /usr/local/bin/ffprobe
COPY --link --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules/valibot ./node_modules/valibot
COPY --from=builder /app/node_modules/franc-min ./node_modules/franc-min
COPY --from=builder /app/node_modules/trigram-utils ./node_modules/trigram-utils
COPY --from=builder /app/node_modules/collapse-white-space ./node_modules/collapse-white-space
COPY --from=builder /app/node_modules/n-gram ./node_modules/n-gram
COPY --link --from=builder /app/dist ./dist
COPY --link --from=builder /app/src/domain ./src/domain
COPY --link --from=builder /app/src/server ./src/server

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.APP_PORT || '3000') + '/api/state').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

USER 1000:1000

CMD ["node", "src/server/index.ts"]

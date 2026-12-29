FROM node:22-slim AS builder

WORKDIR /app

RUN corepack enable

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/cortico-provider-coo/package.json ./packages/cortico-provider-coo/

RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
COPY packages ./packages
COPY vendor ./vendor

RUN pnpm run build && pnpm prune --prod

FROM node:22-slim AS runner

RUN DEBIAN_FRONTEND=noninteractive apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates tzdata \
  && ln -snf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
  && echo Asia/Shanghai > /etc/timezone \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/build ./build
COPY --from=builder /app/src ./src

ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=512 \
    TZ=Asia/Shanghai \
    CORTICO_HOME=/data/home \
    CORTICO_EXTENSIONS_DIR=/data/extensions \
    QQBOT_HOST=0.0.0.0 \
    QQBOT_PORT=17788 \
    QQ_PUSH_HOST=0.0.0.0 \
    QQ_PUSH_PORT=17789 \
    QQBOT_LANGUAGE=zh

EXPOSE 17788 17789
VOLUME ["/data"]

CMD ["./node_modules/.bin/tsx", "src/boot.ts"]

# syntax=docker/dockerfile:1

###############################################################################
# 1. deps — production node_modules only, cached on the lockfile alone
###############################################################################
FROM node:24-alpine AS deps
WORKDIR /app

# Only the two files that decide the tree, so editing source does not
# invalidate this layer and a rebuild skips the install entirely.
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund

###############################################################################
# 2. runtime
###############################################################################
FROM node:24-alpine AS runtime
WORKDIR /app

# tini reaps zombies; pm2 itself is the supervisor above it.
RUN apk add --no-cache tini curl \
 && npm install -g pm2@5 --no-audit --no-fund \
 && npm cache clean --force

ENV NODE_ENV=production \
    PORT=7000 \
    PM2_HOME=/app/.pm2 \
    NPM_CONFIG_UPDATE_NOTIFIER=false

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ecosystem.config.js ./
COPY src ./src
COPY scripts ./scripts

# `uploads` is a mounted volume; it must exist and belong to the app user
# before the drop to non-root, or the first write fails.
RUN mkdir -p uploads .pm2 \
 && chown -R node:node /app

USER node
EXPOSE 7000

# The orchestrator restarts the container only when the API stops
# answering — pm2 restarts a single bad worker long before that.
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/api/v1/health" || exit 1

ENTRYPOINT ["/sbin/tini", "--"]

# pm2-runtime, NOT `pm2 start`: it stays in the foreground as PID 1's child
# and passes SIGTERM down, which is what makes a graceful stop graceful.
CMD ["pm2-runtime", "start", "ecosystem.config.js", "--env", "production"]

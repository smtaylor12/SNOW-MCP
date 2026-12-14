# syntax=docker/dockerfile:1
#
# servicenow-mcp is a stdio server: the client talks to it over stdin/stdout.
# Run it with -i or it will exit as soon as it starts:
#
#   docker build -t servicenow-mcp .
#   docker run -i --rm --env-file .env servicenow-mcp
#
# Config comes from the environment only. .env is excluded from the build
# context on purpose (see .dockerignore), so secrets never end up in a layer.

# ---- build ----
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build \
 && npm prune --omit=dev

# ---- runtime ----
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

# The logger creates its directory on startup, so make sure a relative
# MCP_LOG_FILE (./logs/...) is writable by the non-root user. Mount a volume
# here if you want to keep the logs.
RUN mkdir -p /app/logs && chown node:node /app/logs

# The official image ships a non-root "node" user (uid 1000).
USER node

ENTRYPOINT ["node", "dist/index.js"]

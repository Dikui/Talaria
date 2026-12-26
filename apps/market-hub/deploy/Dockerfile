# Talaria Cloud Market Data Hub (DuckDB-free runtime)
# Requires Node 24+ (built-in node:sqlite WAL).
FROM node:24-slim AS build

WORKDIR /app
RUN corepack enable

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/types/package.json packages/types/
COPY packages/health/package.json packages/health/
COPY packages/data-foundation/package.json packages/data-foundation/
COPY apps/market-hub/package.json apps/market-hub/

# Skip native build scripts (notably @duckdb/node-bindings); @talaria/market-hub
# exclusively imports @talaria/data-foundation/feeds and never loads DuckDB.
RUN pnpm install --frozen-lockfile --ignore-scripts \
  --filter @talaria/market-hub...

COPY packages/types packages/types
COPY packages/health packages/health
COPY packages/data-foundation packages/data-foundation
COPY apps/market-hub apps/market-hub

RUN pnpm --filter @talaria/types build \
  && pnpm --filter @talaria/health build \
  && pnpm --filter @talaria/data-foundation build \
  && pnpm --filter @talaria/market-hub build

FROM node:24-slim AS runtime

ENV NODE_ENV=production
ENV TALARIA_HUB_HOST=0.0.0.0
ENV TALARIA_HUB_PORT=8787
ENV TALARIA_HUB_DATA_DIR=/var/lib/talaria-hub

WORKDIR /app
COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/types/package.json /app/packages/types/
COPY --from=build /app/packages/types/dist /app/packages/types/dist
COPY --from=build /app/packages/types/node_modules /app/packages/types/node_modules
COPY --from=build /app/packages/health/package.json /app/packages/health/
COPY --from=build /app/packages/health/dist /app/packages/health/dist
COPY --from=build /app/packages/health/node_modules /app/packages/health/node_modules
COPY --from=build /app/packages/data-foundation/package.json /app/packages/data-foundation/
COPY --from=build /app/packages/data-foundation/dist /app/packages/data-foundation/dist
COPY --from=build /app/packages/data-foundation/node_modules /app/packages/data-foundation/node_modules
COPY --from=build /app/apps/market-hub/package.json /app/apps/market-hub/
COPY --from=build /app/apps/market-hub/dist /app/apps/market-hub/dist
COPY --from=build /app/apps/market-hub/node_modules /app/apps/market-hub/node_modules

RUN mkdir -p /var/lib/talaria-hub && chown -R node:node /var/lib/talaria-hub
USER node

VOLUME ["/var/lib/talaria-hub"]
EXPOSE 8787

# Requires TALARIA_HUB_TOKEN in container environment (all endpoints enforce Bearer auth).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.TALARIA_HUB_PORT || '8787') + '/api/v1/health', { headers: { Authorization: 'Bearer ' + (process.env.TALARIA_HUB_TOKEN || '') } }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/market-hub/dist/cli.js", "--config", "/etc/talaria-hub/config.json"]

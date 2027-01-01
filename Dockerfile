# syntax=docker/dockerfile:1
# One image for every role (ADR 0007): web app, sync worker, scheduler, migrations, CLI.

# exact patch release: 22.23.4 fixes the October 2026 security release, incl. CVE-2026-111497
# (Node2Shell, Brotli RCE); a floating tag could come from a stale build cache
FROM node:22.23.4-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY . .
RUN npm run build && npm run build:worker && npm prune --omit=dev

FROM node:22.23.4-bookworm-slim AS runtime
# behind the reverse proxy: the public origin is https://<Host>, the scheme comes from X-Forwarded-Proto.
# The client IP (rate limits, security logs; ADR 0011) is the rightmost X-Forwarded-For address,
# the one Nginx Proxy Manager appends: whatever a client writes into the header comes before it.
# Another proxy in front of NPM (e.g. Cloudflare) means one more hop: XFF_DEPTH=2 in .env.
# METRICS_PORT: Prometheus metrics of the app, the worker and the scheduler (ADR 0016), reachable
# on the stack's network only; the reverse proxy forwards port 3000 alone.
ENV NODE_ENV=production \
	PORT=3000 \
	PROTOCOL_HEADER=x-forwarded-proto \
	ADDRESS_HEADER=x-forwarded-for \
	XFF_DEPTH=1 \
	METRICS_PORT=9464
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY --from=build /app/dist ./dist
COPY --from=build /app/drizzle ./drizzle
USER node
EXPOSE 3000
# per-role commands and healthchecks are set in deploy/compose.yaml
CMD ["node", "build"]

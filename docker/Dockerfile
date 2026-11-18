FROM oven/bun:1.4.0 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/hub-api/package.json apps/hub-api/package.json
COPY apps/mock-erp/package.json apps/mock-erp/package.json
COPY apps/web-dashboard/package.json apps/web-dashboard/package.json
COPY packages/canonical-ir/package.json packages/canonical-ir/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/marketplace-adapters/package.json packages/marketplace-adapters/package.json
COPY packages/tsconfig/package.json packages/tsconfig/package.json
COPY packages/ui/package.json packages/ui/package.json
RUN --mount=type=cache,id=omnihub-bun-1.4,target=/root/.bun/install/cache,sharing=locked bun install --frozen-lockfile --network-concurrency=8

FROM dependencies AS web-build
COPY apps/web-dashboard apps/web-dashboard
COPY packages/ui packages/ui
COPY packages/canonical-ir packages/canonical-ir
COPY packages/tsconfig packages/tsconfig
ARG VITE_TURNSTILE_SITE_KEY
# Integrated transport deliberately has no API build origin; it follows the opened origin.
RUN test -n "$VITE_TURNSTILE_SITE_KEY" && VITE_HUB_API_URL= bun run --filter web-dashboard build

FROM dependencies AS production-dependencies
RUN --mount=type=cache,id=omnihub-bun-1.4,target=/root/.bun/install/cache,sharing=locked rm -rf node_modules apps/*/node_modules packages/*/node_modules && bun install --production --frozen-lockfile --network-concurrency=8

FROM oven/bun:1.4.0 AS runtime
WORKDIR /app
COPY --from=production-dependencies /app/ /app/
COPY packages/canonical-ir/src packages/canonical-ir/src
COPY packages/database/src packages/database/src
COPY packages/marketplace-adapters/src packages/marketplace-adapters/src
COPY packages/marketplace-adapters/tests/fixtures/meli-order-legacy.json packages/marketplace-adapters/tests/fixtures/meli-order-legacy.json
COPY apps/hub-api/src apps/hub-api/src
COPY apps/hub-api/scripts/docker-migrate.ts apps/hub-api/scripts/docker-migrate.ts
COPY apps/hub-api/scripts/docker-fixture.ts apps/hub-api/scripts/docker-fixture.ts
COPY apps/hub-api/scripts/docker-provision-business.ts apps/hub-api/scripts/docker-provision-business.ts
COPY apps/hub-api/scripts/docker-erp-ops.ts apps/hub-api/scripts/docker-erp-ops.ts
COPY apps/hub-api/scripts/docker-meli-listing.ts apps/hub-api/scripts/docker-meli-listing.ts
COPY apps/mock-erp/src apps/mock-erp/src
COPY packages/database/drizzle packages/database/drizzle
COPY --from=web-build /app/apps/web-dashboard/dist /app/site
ARG VITE_TURNSTILE_SITE_KEY
ENV DASHBOARD_DIST=/app/site HUB_HOST=0.0.0.0 HUB_PORT=3000 VITE_TURNSTILE_SITE_KEY=$VITE_TURNSTILE_SITE_KEY
USER bun
EXPOSE 3000
CMD ["bun", "apps/hub-api/src/index.ts"]

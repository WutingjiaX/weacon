FROM node:24.18.1-bookworm-slim AS build
WORKDIR /srv/weacon
ENV NEXT_TELEMETRY_DISABLED=1 CI=true
RUN npm install --global pnpm@11.13.1 --registry=https://registry.npmjs.org/
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY platform/package.json platform/
COPY dashboard/package.json dashboard/
COPY weacon-mac/package.json weacon-mac/
COPY weacon-agent/package.json weacon-agent/
COPY weacon-cli/package.json weacon-cli/
RUN pnpm --filter @weacon/weacon-platform install --frozen-lockfile
COPY shared/ shared/
COPY orca-plugin/ orca-plugin/
COPY platform/ platform/
ARG URL_PREFIX=weacon
ENV URL_PREFIX=$URL_PREFIX
RUN NODE_OPTIONS=--max-old-space-size=6144 pnpm --filter @weacon/weacon-platform build && rm -rf platform/.next/cache

FROM node:24.18.1-bookworm-slim
WORKDIR /srv/weacon
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 WEACON_BIND_HOST=0.0.0.0
COPY --from=build /srv/weacon/node_modules/ node_modules/
COPY --from=build /srv/weacon/platform/node_modules/ platform/node_modules/
COPY --from=build /srv/weacon/platform/.next/ platform/.next/
COPY --from=build /srv/weacon/platform/public/ platform/public/
COPY platform/package.json platform/next.config.mjs platform/
COPY platform/bin/ platform/bin/
COPY platform/module/ platform/module/
COPY shared/ shared/
COPY weacon-agent/package.json weacon-agent/
COPY scripts/start.mjs scripts/healthcheck.mjs scripts/
COPY LICENSE ./
USER node
EXPOSE 4600
HEALTHCHECK --interval=10s --start-period=90s --timeout=5s --retries=6 CMD ["node","scripts/healthcheck.mjs"]
CMD ["sh","-ec","node platform/bin/migrate-rds-schema.mjs && exec node scripts/start.mjs"]

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY api/package.json api/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
RUN groupadd -g 10001 orca && useradd -u 10001 -g 10001 -M -d /data -s /usr/sbin/nologin orca && mkdir -p /data && chown orca:orca /data
COPY --from=deps /app/node_modules /app/api/node_modules
COPY api/package.json /app/api/
COPY api/src /app/api/src
COPY docs /app/docs
COPY encoder /app/encoder
COPY VERSION /app/
USER orca
WORKDIR /app/api
VOLUME /data
HEALTHCHECK --interval=30s --start-period=30s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/v1/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]

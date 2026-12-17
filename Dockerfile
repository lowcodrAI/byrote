# syntax=docker/dockerfile:1
# byrote server. Build: docker build -t byrote . A published image must be multi-arch (linux/amd64 and linux/arm64):
# isolated-vm is a native addon, built here for the architecture of the build.

FROM node:22-slim AS build
WORKDIR /app
# isolated-vm compiles when no prebuilt binary fits. If it still fails, npm skips it (it is optional) and byrote uses QuickJS.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-slim
ENV NODE_ENV=production PORT=8321 BYROTE_HOST=0.0.0.0
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY bin bin
COPY package.json LICENSE NOTICE ./
# The SQLite file, when BYROTE_DATABASE_URL is not set, lives in /data.
RUN mkdir /data && chown node:node /data
USER node
WORKDIR /data
EXPOSE 8321
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/v1/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "/app/bin/byrote.js"]
CMD ["server"]

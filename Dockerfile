# renovate: datasource=npm depName=pnpm
ARG PNPM_VERSION=12.31.0

# What the server depends on, without its version: a release with the same
# packages then keeps the layer that has them
FROM --platform=$BUILDPLATFORM node:26.15.1-alpine AS manifest
WORKDIR /app
COPY package.json ./
RUN node -e "const { version, scripts, ...rest } = require('./package.json'); \
    fs.writeFileSync('package.json', JSON.stringify(rest))"

# The packages are plain JavaScript and Python: the same for each platform
FROM --platform=$BUILDPLATFORM node:26.15.1-alpine AS packages
ARG PNPM_VERSION
RUN npm install --global pnpm@${PNPM_VERSION}
WORKDIR /app
COPY .npmrc pnpm-lock.yaml pnpm-workspace.yaml ./
COPY tools ./tools
COPY --from=manifest /app/package.json ./
RUN pnpm install --prod --frozen-lockfile --filter node-mp3stream

FROM node:26.15.1-alpine

# Any user may write the logs, so that the container can run without root:
# docker run --user <uid>:<gid>
RUN apk add --no-cache python3 py3-mutagen \
    && ln -sf python3 /usr/bin/python \
    && mkdir -p /app/logs && chmod 1777 /app/logs

# for the commands, such as `pnpm users`
ARG PNPM_VERSION
RUN npm install --global pnpm@${PNPM_VERSION} && rm -rf /root/.npm
# they run what is here: no other pnpm, and no installing first
ENV pnpm_config_pm_on_fail=ignore pnpm_config_verify_deps_before_run=false

WORKDIR /app

COPY --from=packages /app/node_modules ./node_modules
COPY package.json LICENSE ./
COPY src ./src

# the settings come from the container, never from the image:
# docker run --env-file .env.docker

EXPOSE 16882

CMD ["node", "src/server.ts"]

FROM node:26.15.1-alpine

# renovate: datasource=npm depName=pnpm
ARG PNPM_VERSION=12.31.0
RUN npm install --global pnpm@${PNPM_VERSION}

RUN apk add --no-cache python3 py3-mutagen \
    && ln -sf python3 /usr/bin/python

WORKDIR /app

COPY . ./

RUN pnpm install --frozen-lockfile

# Any user may write the logs, so that the container can run without root:
# docker run --user <uid>:<gid>
RUN mkdir -p logs && chmod 1777 logs

# the settings come from the container, never from the image:
# docker run --env-file .env.docker

EXPOSE 16882

CMD ["node", "src/server.ts"]

FROM node:26.15.1-alpine

# renovate: datasource=npm depName=pnpm
ARG PNPM_VERSION=12.29.0
RUN npm install --global pnpm@${PNPM_VERSION}

RUN apk update \
    && apk add sqlite \
    && apk add python3 \
    && apk add py3-mutagen \
    && apk add socat \
    && ln -sf python3 /usr/bin/python

WORKDIR /app

COPY . ./

RUN pnpm install --frozen-lockfile

COPY .env.docker ./.env

EXPOSE 16882

CMD ["node", "src/app.ts"]

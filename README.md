# Node MP3-Stream

The music server behind [JSMusicDB](https://www.jsmusicdb.com). It keeps your
music collection on your own machine or NAS and serves it to the JSMusicDB app,
which you sign in to with an account on this server.

It does:

- **Streaming.** MP3, FLAC, M4A, Ogg Vorbis and the other formats the scanner
  reads, including albums in one file split by a cue sheet. Album art is served
  too.
- **Library scanning.** It uses [scanner.py](https://github.com/lucienimmink/scanner.py)
  to read the tags, scans again only the folders that changed, and looks up
  missing MusicBrainz IDs.
- **Accounts.** Sign in with JWT access tokens and refresh tokens that rotate.
  Accounts are managed from the command line.
- **Remote playback.** Play on DLNA renderers and Google Cast devices on your
  network, or on another JSMusicDB app signed in to the same account.
- **Uploads.** Add files to the collection from the app. They are tagged and
  named with a foobar2000 pattern, and a replaced file is kept for 30 days.
- **Plugins.** It stores and serves JSMusicDB plugins, but never runs their
  code.
- **Live events.** A server-sent event stream (`/stream`) tells open apps about
  scan progress, plugin changes and playback.
- **Logs and telemetry.** It writes log files that rotate, and can send traces
  and logs to an OpenTelemetry collector such as Grafana LGTM. JSMusicDB's own
  reports go there too.

The server is written in TypeScript with [Hono](https://hono.dev) and runs on
[Node.js](https://nodejs.org/en/). Library scanning and uploads also need
Python 3 with the `mutagen` package (`python -m pip install mutagen`). The
Docker image already includes them.

## Contents

- [Getting started](#getting-started)
- [Commands](#commands)
- [How the code is laid out](#how-the-code-is-laid-out)
- [The API](#the-api)
- [Documentation](#documentation)
- [Breaking changes](#breaking-changes)
- [Credits](#credits)

Only want to run the server? The [install guide](https://www.jsmusicdb.com/install/)
takes you through it, and [Docker](docs/DOCKER.md) has the details.

## Getting started

You need [Node.js 26](https://nodejs.org/en/), [pnpm](https://pnpm.io/), and
Python 3 with `mutagen` to scan and upload.

```sh
git clone --recurse-submodules https://github.com/lucienimmink/node-mp3stream.git
cd node-mp3stream
pnpm install --frozen-lockfile
```

If you cloned without `--recurse-submodules`, run `git submodule update --init`
to fetch the API spec.

Create a file named `.env` in the project folder. These settings are enough to
start; [Configuration](docs/CONFIGURATION.md) has the rest:

```sh
MUSICPATH=/path/to/your/music
MUSICDB=./public/data
```

Then add an account and start the server, which listens on port 16882:

```sh
pnpm users add <name>
pnpm dev
```

## Commands

| Command              | What it does                                                                      |
| -------------------- | --------------------------------------------------------------------------------- |
| `pnpm start`         | Starts the server                                                                 |
| `pnpm dev`           | The same, and restarts it when a file changes                                     |
| `pnpm test`          | Runs all tests; `test:unit`, `test:contract` and `test:integration` run one kind  |
| `pnpm typecheck`     | Checks the types                                                                  |
| `pnpm spec:generate` | Makes the types and validation of the API again, after a change to `api-spec/`    |
| `pnpm validate`      | Checks the spec, the generated code and the types, and runs the tests: run it before you push |
| `pnpm users`         | Manages [accounts](docs/ACCOUNTS.md)                                              |
| `pnpm plugins`       | Manages [plugins](docs/PLUGINS.md)                                                |
| `pnpm uploads`       | Lists and removes files that [uploads](docs/UPLOADS.md) replaced                  |

Node.js runs the TypeScript as it is, so there is no build step.

## How the code is laid out

| Folder                              | What is in it                                                     |
| ----------------------------------- | ----------------------------------------------------------------- |
| `src/server.ts`, `src/app.ts`       | Where the server starts, and the app with its routes              |
| `src/routes`, `src/middleware`      | The endpoints, and what runs before them, such as the token check |
| `src/auth`                          | Accounts, keys and tokens                                         |
| `src/library`                       | Scanning, the collection, album art and audio                     |
| `src/playback`                      | Playing on DLNA and Cast devices, and on other JSMusicDB apps     |
| `src/plugins`, `src/uploads`        | Storing plugins, and taking in uploads                            |
| `src/platform`                      | Logs, telemetry and what else the rest builds on                  |
| `src/cli`                           | The `pnpm users`, `plugins` and `uploads` commands                |
| `src/openapi`, `src/generated`      | Validation against the API spec; `generated` is never edited      |
| `api-spec`                          | The API spec, a submodule with a [repository of its own](https://github.com/lucienimmink/node-mp3stream-openapi-spec) |

## The API

The HTTP API is described in OpenAPI in [api-spec/openapi.yaml](api-spec/openapi.yaml).
Sign in for an access token, and send it as a Bearer token; see
[Keys and tokens](docs/ACCOUNTS.md#keys-and-tokens). An app then builds the
collection with `POST /rescan`.

## Documentation

| Document                                                                  | What it covers                                                     |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [Configuration](docs/CONFIGURATION.md)                                    | Every setting                                                      |
| [Docker](docs/DOCKER.md)                                                  | Docker Compose, running without root, Synology, UGREEN, the image  |
| [HTTPS](docs/HTTPS.md)                                                    | What a reverse proxy has to pass on                                |
| [Accounts and sign-in](docs/ACCOUNTS.md)                                  | Managing accounts, keys and tokens                                 |
| [The collection and its art](docs/COLLECTION.md)                          | Scanning, MusicBrainz IDs, caching and thumbnails                  |
| <a name="remote-playback"></a>[Remote playback](docs/REMOTE-PLAYBACK.md)  | Playing on TVs, speakers and other apps, and firewalls             |
| [Uploads](docs/UPLOADS.md)                                                | How files get into the collection, and where replaced ones go      |
| [Plugins](docs/PLUGINS.md)                                                | Installing plugins, and what a plugin may hold                     |
| [Logs and telemetry](docs/TELEMETRY.md)                                   | Log files, and OpenTelemetry                                       |

## Breaking changes

What to change yourself when you update from an earlier version. Versions that
are not listed need nothing.

### 9.0.0

- The collection, `/data/node-music.v2.json`, is only for signed-in accounts:
  without an access token the answer is a 401. JSMusicDB sends the token from
  5.14.1 on, so update the app too. Your own scripts have to send it as well.
  See [The collection and its art](docs/COLLECTION.md).

### 8.1.1

- The server no longer does HTTPS itself: `USESSL`, `SSLKEY` and `SSLCERT` do
  nothing any more. Put a reverse proxy in front of it; see [HTTPS](docs/HTTPS.md).
- The server starts from `src/server.ts` and no longer from `src/app.ts`. Only
  matters if you start it without `pnpm start` or the Docker image.

### 7.0.0

- The collection is `node-music.v2.json`, in a new format, and no longer
  `node-music.json`. Versions of JSMusicDB that only know the old file show
  "music data file not found": update the app.
- The first scan reads every file again, so it takes longer than usual.

### 6.0.0

- Everyone has to sign in again. Access tokens expire after 24 hours and are
  sent as a Bearer token, never in a URL.
- For apps and scripts that use the API: `/listen` is gone, and audio now goes
  through `POST /api/media`. `/rescan` is a `POST` and no longer a `GET`, and
  `/login` a `GET` and no longer a `POST`.
- The first start no longer asks for settings and an account. Put the settings
  in `.env`, and add accounts with `pnpm users add <name>`.
- The project uses pnpm and no longer npm.

## Credits

node-mp3stream is made by [Lucien Immink](https://github.com/lucienimmink), with the help of:

- [@Gary0302](https://github.com/Gary0302): closing audio early, such as by skipping a track, is
  no longer logged as a read error ([#397](https://github.com/lucienimmink/node-mp3stream/issues/397),
  [#398](https://github.com/lucienimmink/node-mp3stream/pull/398)).

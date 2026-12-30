# Configuration

[← README](../README.md)

- [Server and collection](#server-and-collection)
- [Accounts and sign-in](#accounts-and-sign-in)
- [Plugins and uploads](#plugins-and-uploads)
- [Remote playback](#remote-playback)
- [Logs and telemetry](#logs-and-telemetry)

Settings are read from `.env` in the project folder, or from the environment.
In Docker they come from `.env.docker` (see [Docker](DOCKER.md));
[.env.docker.example](../.env.docker.example) lists them all.

## Server and collection

| Setting             | Default                         | What it does                                                                          |
| ------------------- | ------------------------------- | ------------------------------------------------------------------------------------- |
| `PORT`              | `16882`                         | The port the server listens on                                                        |
| `MUSICPATH`         |                                 | The folder with your music. Required to scan, stream and upload                       |
| `MUSICDB`           | `./public/data`                 | Where the collection and scan state are kept. Set it explicitly: scanning requires it |
| `PYTHON_EXECUTABLE` | `python3` (`python` on Windows) | The Python that runs the scanner and writes tags                                      |
| `LISTENBRAINZ_TOKEN` |                                | A ListenBrainz user token: the scanner looks up MusicBrainz IDs with ListenBrainz first |
| `LASTFM_API_KEY`    |                                 | A Last.fm API key: the scanner looks up MusicBrainz IDs with Last.fm last             |

## Accounts and sign-in

| Setting            | Default                               | What it does                                                         |
| ------------------ | ------------------------------------- | -------------------------------------------------------------------- |
| `JWT_SECRET`       | generated in `public/data/secure`     | The key access tokens are signed with; at least 32 characters. Set it when several instances must accept each other's tokens |
| `USERS_DB`         | `public/data/secure/users.db`         | The accounts database                                                |
| `REFRESH_TOKEN_DB` | `public/data/secure/refresh-tokens.db`| The refresh tokens database                                          |

## Plugins and uploads

| Setting                | Default                      | What it does                                              |
| ---------------------- | ---------------------------- | --------------------------------------------------------- |
| `PLUGINS_DIR`          | `public/data/plugins`        | Where [plugins](PLUGINS.md) are kept                        |
| `UPLOADS_DIR`          | `public/data/secure/uploads` | Staging, replaced files and hashes for [uploads](UPLOADS.md) |
| `UPLOAD_MAX_FILE_SIZE` | `2147483648` (2 GiB)         | The largest file an upload takes, in bytes                |

## Remote playback

See [Remote playback](REMOTE-PLAYBACK.md).

| Setting             | Default                               | What it does                                                        |
| ------------------- | ------------------------------------- | ------------------------------------------------------------------- |
| `REMOTE_PLAYBACK`   | `true`                                | `false` turns playing on DLNA and Cast devices off                  |
| `RENDERER_BASE_URL` | the server's own LAN address and port | The address devices fetch music from, such as `http://192.168.1.17:16882` |
| `PUBLIC_BASE_URL`   | none                                  | The server's https address on the internet, for Cast album art      |
| `CAST_APP_ID`       | Google's Default Media Receiver       | The Cast receiver app devices play in                               |
| `PLAYBACK_SESSIONS` | `public/data/secure/playback-sessions.json` | What other JSMusicDB apps play, kept for when the server restarts |
| `CAST_DEBUG`        | `false`                               | `true` shows the JSMusicDB receiver's debug overlay on the TV       |

## Logs and telemetry

See [Logs and telemetry](TELEMETRY.md).

| Setting                       | Default          | What it does                                                         |
| ----------------------------- | ---------------- | -------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | off              | The OpenTelemetry collector (OTLP over HTTP). Telemetry is on only when this is set |
| `OTEL_EXPORTER_OTLP_HEADERS`  |                  | Headers for a collector that needs a login, such as `Authorization=Bearer …` |
| `OTEL_SERVICE_NAME`           | `node-mp3stream` | The service name traces and logs are sent under                      |

Relative paths are taken from the folder the server runs in.

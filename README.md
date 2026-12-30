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

The HTTP API is described in OpenAPI in [api-spec/openapi.yaml](api-spec/openapi.yaml).

The server is written in TypeScript with [Hono](https://hono.dev) and runs on
[Node.js](https://nodejs.org/en/). Library scanning and uploads also need
Python 3 with the `mutagen` package (`python -m pip install mutagen`). The
Docker image already includes them.

## Install

`git clone https://github.com/lucienimmink/node-mp3stream.git` or download [this file](https://github.com/lucienimmink/node-mp3stream/archive/master.zip)

then

`pnpm install --frozen-lockfile`

## Configuration

Settings are read from `.env` in the project folder, or from the environment.
In Docker they come from `.env.docker` (see [Docker](#docker));
[.env.docker.example](.env.docker.example) lists them all.

**Server and collection**

| Setting             | Default                         | What it does                                                                          |
| ------------------- | ------------------------------- | ------------------------------------------------------------------------------------- |
| `PORT`              | `16882`                         | The port the server listens on                                                        |
| `MUSICPATH`         |                                 | The folder with your music. Required to scan, stream and upload                       |
| `MUSICDB`           | `./public/data`                 | Where the collection and scan state are kept. Set it explicitly: scanning requires it |
| `PYTHON_EXECUTABLE` | `python3` (`python` on Windows) | The Python that runs the scanner and writes tags                                      |
| `LISTENBRAINZ_TOKEN` |                                | A ListenBrainz user token: the scanner looks up MusicBrainz IDs with ListenBrainz first |
| `LASTFM_API_KEY`    |                                 | A Last.fm API key: the scanner looks up MusicBrainz IDs with Last.fm last             |

**Accounts and sign-in**

| Setting            | Default                               | What it does                                                         |
| ------------------ | ------------------------------------- | -------------------------------------------------------------------- |
| `JWT_SECRET`       | generated in `public/data/secure`     | The key access tokens are signed with; at least 32 characters. Set it when several instances must accept each other's tokens |
| `USERS_DB`         | `public/data/secure/users.db`         | The accounts database                                                |
| `REFRESH_TOKEN_DB` | `public/data/secure/refresh-tokens.db`| The refresh tokens database                                          |

**Plugins and uploads**

| Setting                | Default                      | What it does                                              |
| ---------------------- | ---------------------------- | --------------------------------------------------------- |
| `PLUGINS_DIR`          | `public/data/plugins`        | Where [plugins](#plugins) are kept                        |
| `UPLOADS_DIR`          | `public/data/secure/uploads` | Staging, replaced files and hashes for [uploads](#uploads) |
| `UPLOAD_MAX_FILE_SIZE` | `2147483648` (2 GiB)         | The largest file an upload takes, in bytes                |

**[Remote playback](#remote-playback)**

| Setting             | Default                               | What it does                                                        |
| ------------------- | ------------------------------------- | ------------------------------------------------------------------- |
| `REMOTE_PLAYBACK`   | `true`                                | `false` turns playing on DLNA and Cast devices off                  |
| `RENDERER_BASE_URL` | the server's own LAN address and port | The address devices fetch music from, such as `http://192.168.1.17:16882` |
| `PUBLIC_BASE_URL`   | none                                  | The server's https address on the internet, for Cast album art      |
| `CAST_APP_ID`       | Google's Default Media Receiver       | The Cast receiver app devices play in                               |
| `CAST_DEBUG`        | `false`                               | `true` shows the JSMusicDB receiver's debug overlay on the TV       |

**[Logs and telemetry](#logs-and-telemetry)**

| Setting                       | Default          | What it does                                                         |
| ----------------------------- | ---------------- | -------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | off              | The OpenTelemetry collector (OTLP over HTTP). Telemetry is on only when this is set |
| `OTEL_EXPORTER_OTLP_HEADERS`  |                  | Headers for a collector that needs a login, such as `Authorization=Bearer …` |
| `OTEL_SERVICE_NAME`           | `node-mp3stream` | The service name traces and logs are sent under                      |

Relative paths are taken from the folder the server runs in.

## Run

`pnpm start` (or `pnpm dev` to restart when a file changes)

The JWT signing key is generated and persisted in `public/data/secure/jwt-secret`.
The key pair JSMusicDB encrypts the sign-in with is generated in
`public/data/secure/public-key.json` and `private-key.json`. Earlier versions
kept it in the working folder as `.public-key.json` and `.private-key.json`.
The server moves it on start, so apps that already have the public key can
still sign in, and in Docker it now survives replacing the container.
Set `JWT_SECRET` (at least 32 characters) when multiple instances need to share tokens.
Tokens expire after 24 hours; tokens issued before this upgrade require users to sign in again.
Cross-origin requests are allowed from all origins; no `CORS_ORIGINS`
configuration is needed. Protected endpoints still require a valid Bearer
token.

Authentication returns an access JWT (`jwt`) and a refresh token
(`refreshToken`). Send the access JWT as a Bearer token. When it expires, send
the refresh token in the JSON body of `POST /refresh-token`; store the returned
refresh token and discard the previous one because refresh tokens rotate after
each successful request. Refresh tokens expire after 30 days. Never put either
token in a URL.

## Accounts

Accounts are kept in `public/data/secure/users.db`. Manage them from the
command line:

```sh
pnpm users add <name>              # asks for the password, and whether the account may install plugins and upload
pnpm users plugins <name> on|off   # allow or forbid installing and managing plugins later
pnpm users uploads <name> on|off   # allow or forbid uploading files to the collection later
pnpm users list
pnpm users password <name>         # set another password; signs the account out on every device
pnpm users signout <name>          # sign the account out on every device, such as after losing a phone
pnpm users remove <name>           # remove the account; the music stays
```

These work at once, without restarting the server. Only what is open already goes
on for a moment: the event stream for up to 15 seconds, and a media address for up
to 15 minutes. Servers that share a `JWT_SECRET` have to share
`USERS_DB` as well, or signing out counts for one of them only.

After signing in, build the music database with `POST /rescan`.

## The collection

[scanner.py](https://github.com/lucienimmink/scanner.py) 3 writes the
collection to `MUSICDB` as `node-music.v2.json`, in format 2; the server
serves it as `/data/node-music.v2.json`, with `Cache-Control: public,
max-age=0`. JSMusicDB's previous major reads `node-music.json` and shows
"music data file not found" with this version. On start, the server removes
the `node-music.json` an earlier scanner left once `node-music.v2.json`
exists, so an old client gets a 404 and not an old collection.

A scan ends with a lookup of missing MusicBrainz IDs, which writes the
collection again. `POST /lookup` starts a lookup on its own. `/progress` and
the `library.scan-progress` event report `scanning`, then `looking-up`, then
`ready`; the library can be used as soon as the status is `looking-up`.
While the lookup runs, they also say what it does in `lookup`: indexing the
canonical data, or the artists and albums done and found, the service asked
and the one looked up now, and the services left out. The
first scan with scanner.py 3 reads every file, and its lookup can take up to
about 50 minutes for a large library.

The IDs come from the
[MetaBrainz canonical data](https://musicbrainz.org/doc/Canonical_MusicBrainz_data)
when you extract a dump into `secure/musicbrainz-canonical` in `MUSICDB`
(`public/data/secure/musicbrainz-canonical` by default): no request goes
out for what it has. For the rest, the scanner asks ListenBrainz (with
`LISTENBRAINZ_TOKEN`), MusicBrainz, then Last.fm (with `LASTFM_API_KEY`), so
the lookup goes on while MusicBrainz is busy. Each of these web services
can be turned off in JSMusicDB (`PUT /api/lookup/services`), for instance
while one is slow; the choice is kept in `secure/lookup-services.json` in
`MUSICDB`, and every scan and lookup passes it to the scanner as `--skip`
(scanner.py 3.4.0 or later). See the
[scanner.py README](https://github.com/lucienimmink/scanner.py#musicbrainz-ids).

The scanner keeps `.scanner-state.json` and `.scanner.lock` next to the
collection; they are never served. Only one scan of a collection runs at a
time. When another scan holds the lock (a cron job, or a scan from another
machine over SMB to the same `MUSICDB`), the server reports `scanning`,
tries again every minute and gives up after an hour.

The server compresses the collection with Brotli or gzip, which makes it about
five times smaller to download, and keeps the result in memory until a scan
writes it again. A client that has the latest version gets a `304 Not
Modified` (`ETag` and `Last-Modified`), and downloads nothing. A reverse proxy
doesn't have to compress it, but has to pass `Accept-Encoding` and
`If-None-Match`, as they do unless told otherwise.

## Artwork

The server serves the art in `cache` in `MUSICDB`, where
[art-downloader](https://github.com/lucienimmink/art-downloader) and uploads
from JSMusicDB put it. `GET /image` finds the art of an album or artist. With
`THUMBNAILS`, art-downloader also makes a version of at most 400 by 400
pixels, in `cache/400`; `GET /image` then gives its address too, as
`thumbnail`. The server doesn't resize art itself: art that was uploaded or
replaced has no thumbnail until art-downloader has run again.

## Remote playback

node-mp3stream can play music on devices on your network: DLNA renderers,
such as TVs, receivers and network speakers, and Google Cast devices, such as
a Chromecast, Google TV, Android TV or a Cast speaker. Cast plays through
Google's Default Media Receiver, or the JSMusicDB receiver with
`CAST_APP_ID`; there is nothing to install on the device.
An app like JSMusicDB lists them and tells the
server what to play; the device fetches the music from the server itself, so
the app only acts as a remote control. Every signed-in account can see and
control every device; another JSMusicDB app is only for its own account (see
[Playing on another JSMusicDB app](#playing-on-another-jsmusicdb-app)).

The server looks for devices when it starts and every 5 minutes after that.
It also listens for DLNA devices announcing themselves on UDP port 1900, so
a renderer that starts shows up within moments, also where the network or a
firewall drops the answers to its search, as on some NAS setups.
It turns down files a device can't play before sending them to it; there is no
transcoding. Cast devices play MP3, AAC/M4A, FLAC up to 96 kHz/24-bit, Opus,
Vorbis and WAV; an ALAC file in an M4A fails to load on them.

Settings:

- `REMOTE_PLAYBACK=false` turns remote playback off. It is on by default.
- `RENDERER_BASE_URL` is the address devices use to fetch music, such as
  `http://192.168.1.17:16882`. Without it, the server uses its own address on
  the local network and `PORT`. Set it when that guess is wrong, for example
  behind a reverse proxy or with more than one network.
- `PUBLIC_BASE_URL` is the server's https address on the internet, such as
  `https://music.example.org`. A Cast device loads album art from the
  internet over https, so it can't use the server's cached art at its local
  address. With this set, it gets the cached art here, and the art the app
  shows only when the cache has none. An address that isn't https is ignored.
- `CAST_APP_ID` is the Cast receiver app devices play in, by its app ID.
  Without it, Google's Default Media Receiver, which shows the album art and
  the track's names. The JSMusicDB receiver also shows the next track and the
  time of a track in a cue sheet. When a device can't start the app (it is
  not published yet, or not for that device), the server uses the Default
  Media Receiver there instead, and tries again after 15 minutes.
- `CAST_DEBUG=true` shows the JSMusicDB receiver's debug overlay on the TV:
  load errors and a sound level meter.

Devices fetch music over plain HTTP from the server's own port, not through
a reverse proxy.

The album art a device shows: a Cast device gets the art the client shows,
from its public address, such as the Cover Art Archive, and the art in the
server's artwork cache when the client sends none. A DLNA device gets the
cached art, over the local network, and the client's art only when the cache
has none.

The network has to let the devices in:

- **Firewall:** devices connect to the server's port. If the machine running
  node-mp3stream has a firewall that drops incoming connections, allow them,
  for example with ufw: `sudo ufw allow from 192.168.1.0/24 to any port 16882 proto tcp`.
- **Finding devices:** the server asks the network for devices, and they
  answer over UDP. Cast devices answer to the mDNS group, which Ubuntu's ufw
  lets in by default. DLNA devices answer straight to the server, from their
  port 1900, which a firewall that drops incoming traffic drops too; allow it
  with `sudo ufw allow proto udp from 192.168.1.0/24 port 1900`.
- **Synology:** DSM has no ufw. If its firewall is on, add a rule under
  Control Panel → Security → Firewall → Edit Rules → Create: custom
  destination port TCP `16882`, source IP subnet `192.168.1.0` /
  `255.255.255.0`, action Allow. Move the rule above any rule that denies
  everything, because DSM checks rules from top to bottom.
- **UGREEN:** if the firewall is on, add a rule under Control Panel → Security →
  Firewall: custom TCP port `16882`, source IP `192.168.1.0/24`, allow. Here too
  the first rule that matches counts.
- **Docker:** finding devices uses multicast, which doesn't cross Docker's
  default bridge network. Use `network_mode: host` in Docker Compose, as in
  [compose.example.yaml](compose.example.yaml), or `docker run --network host`
  (in place of `-p 16882:16882`), and set `RENDERER_BASE_URL` to the host's address.

Cast devices whose volume is fixed, such as a TV streamer, report no volume
control; their volume is the TV's.

### Playing on another JSMusicDB app

The JSMusicDB app can also be played on from another JSMusicDB app signed in
to the same account, so a phone can be the remote for the app on a
computer. Only the installed app takes part, on both sides, not a browser
tab; it can be turned off in its preferences (_Play here from other
devices_). The app that plays fetches the music itself, at the address it
uses for the server, so this needs no firewall rule, no `RENDERER_BASE_URL`
and no `--network host`. Only that account sees and controls it.

The app shows up when it opens its event stream and registers, and goes 30
seconds after its last event stream closed, so a reload doesn't drop it. Its
volume stays with the app itself, not the remote. When someone takes over in
the app that plays (with the × on its _From …_ pill, or by playing
something else there), the remote lets go.

An app that closes, or turns _Play here from other devices_ off, goes at once
or within those 30 seconds. The app also renews its registration every 20
seconds; one that drops off the network without closing its connection,
such as a laptop that is suspended or a phone that loses Wi-Fi, goes once
the server hasn't heard from it in 90 seconds. Commands to it fail after 5
seconds meanwhile.

The app that plays gets the whole playlist and moves on to the next track by
itself, without a gap; the server follows it. The app that controls it
can't be picked there in turn.

A player that says it can, such as the DAC player on a shared device, also gets
how the music should sound: the ReplayGain, balance and equalizer of the app
that controls it. The server keeps the last of it while the music plays, in
memory only, and sends it with every track it starts there. Every other device
plays as it did.

The DAC player also says whether it has its DAC to itself or shares it with other
programs, and an app can change that. The player remembers it, not the server.

### Following another JSMusicDB app

An app can also follow what another one plays of its own: it shows the track,
the queue and the position, presses the buttons of that app, and adds albums to
its queue when that app is new enough to take them. The music
stays with the app that plays, which also scrobbles it, and goes on when the
one that follows goes away. The same apps take part, with the same preference
and for the same account only. The server passes the commands on and keeps the
latest of what each app plays, in memory only.

## HTTPS

The server only speaks plain HTTP. Put it behind a reverse proxy, such as
nginx, Caddy, Traefik or the one in Synology DSM, to serve it over HTTPS. The
proxy has to pass the `Host` header (or `X-Forwarded-Host`) and
`X-Forwarded-Proto`, so that the server hands out `https` addresses for the
music. Otherwise the browser blocks them as mixed content. Have it pass
`X-Forwarded-For` too: after 10 failed sign-ins in 15 minutes the server refuses
more from the same address, and without that header everyone behind the proxy
counts as one address. After 50 failed sign-ins to one account, from any address,
it refuses more to that account for a while. Apps that are signed in keep working. Keep the proxy's
timeouts long, or turn them off, for `/stream`, the event stream, and for
large uploads.

[Remote playback](#remote-playback) devices skip the proxy and fetch music over
HTTP from the server's port.

## Docker

The published image, `jsmusicdb/node-mp3stream:latest`, is for Intel and AMD
(`linux/amd64`) and for 64-bit ARM (`linux/arm64`), such as many NASes and a
Raspberry Pi 3 or newer with a 64-bit system. Docker picks the right one by
itself. There is none for 32-bit ARM, as Node.js no longer has an image for it.

### Docker Compose

This is the recommended way. In a new folder, put
[compose.example.yaml](compose.example.yaml) as `compose.yaml` and
[.env.docker.example](.env.docker.example) as `.env.docker`, and make the folder
for the data:

```sh
mkdir data
chmod 600 .env.docker
```

Then change two things in `compose.yaml`: the path to your music, and `user`,
the numbers `id -u` and `id -g` show. The other settings are in `.env.docker`.
Put a value with a `$` or a `#` in it between single quotes. Start the server,
and add your first account:

```sh
docker compose up -d
docker compose exec node-mp3stream pnpm users add <name>
```

| To                        | Run                                             |
| ------------------------- | ----------------------------------------------- |
| update                    | `docker compose pull && docker compose up -d`   |
| use changed settings      | `docker compose up -d` (a restart is not enough) |
| see the log               | `docker compose logs -f`                        |
| stop and remove it        | `docker compose down`; the data stays           |

Your accounts, keys, plugins and collection are in `data`: that is the folder
to back up.

### Without root

The `user` in `compose.yaml` keeps the server from running as root. It must be
able to read the music, and to write the data folder (and the music folder, for
uploads). The container has only the group you give there, not the user's other
groups. A volume you mount at `/app/logs` must be writable for the user too.

If the container ran as root before, stop it and give the data to the user
first: `sudo chown -R <uid>:<gid> <data folder>`.

With `docker run` the same is `--user <uid>:<gid> --cap-drop ALL --security-opt
no-new-privileges`. An image run without a user runs as root.

### Synology

- Put the folder under `docker`, such as `/volume1/docker/jsmusicdb`. In
  Container Manager, choose Project → Create, pick that folder and use the
  `compose.yaml` in it. A project started from the command line works too, but
  is not listed there.
- `id <user>` over SSH shows the numbers for `user`; `1026` and `100` are the
  first user's.
- Shared folders have their own access rules, which can let every user of the
  NAS read a new file. `chmod 600 .env.docker` and `chmod 700 data/secure` keep
  your tokens, keys and accounts to the owner. If the project can't read
  `.env.docker`, make root its owner.
- A user who may write only as a member of `administrators` can't do so in the
  container. Give the user itself the right, or make it the owner.

### UGREEN

For a NAS with UGOS Pro:

- Install Docker from the App Center. It makes a shared folder named `docker`.
  Make a folder in it, such as `/volume1/docker/jsmusicdb`, with `.env.docker`
  and an empty `data` folder. Upper and lower case matter in these paths:
  `/volume1/Music` is not `/volume1/music`.
- In the Docker app, choose Project → Create. Pick that folder as the storage
  path, paste your `compose.yaml` into the editor and press Deploy.
- Turn on SSH under Control Panel → Terminal for as long as you need it. `id`
  shows the numbers for `user`. An administrator's group is often `10`, not
  `1000`.
- To add your first account, run
  `sudo docker exec -it node-mp3stream pnpm users add <name>` over SSH.
- `chmod 600 .env.docker` and `chmod 700 data/secure` keep your tokens, keys and
  accounts to the owner.
- For HTTPS, run a reverse proxy such as Caddy or Nginx Proxy Manager in a
  container. UGOS itself uses ports 80 and 443: turn off both redirects under
  Control Panel → Device Connection → Portal settings first.

### docker run

Create the settings with `cp .env.docker.example .env.docker`, and change them
where needed. They stay out of the image: the container gets them when it
starts. Earlier images had `.env.docker` inside them.

`pnpm run docker:run` starts the server with those settings; see `package.json`
for the port and the volumes. To play on devices on your network, run the
container with `--network host`; see [Remote playback](#remote-playback). Then
add your first account:
`docker exec -it <container> pnpm users add <name>`

It uses two named volumes, `music-share` for the music and `jsmusicdb-data` for
the data. For music on another computer:

```sh
docker volume create \
--driver local \
--opt type=cifs \
--opt device=//<address>/<folder> \
--opt o=username=<your-user>,password=<your-password> \
music-share
```

For a local folder:

```sh
docker volume create \
--driver local \
--opt type=none \
--opt device=/path/to/your/music \
--opt o=bind \
music-share
```

### Build the image

`pnpm run docker:build` builds it for both platforms, and `pnpm run docker:push`
publishes them under the one name. That needs Docker's containerd image store,
which keeps images for several platforms, and QEMU to run the other platform's
build steps: `docker run --privileged --rm tonistiigi/binfmt --install arm64`.
To build only for your own machine:
`docker build -t jsmusicdb/node-mp3stream:latest .`

## Logs and telemetry

The server writes to the console, `logs/mp3stream.log` and `logs/error.log`.
Each file is kept to 5 MB, with 4 older ones next to it. In Docker they are
in `/app/logs`; mount a volume there to keep them when the container is replaced.

It can also send its traces and logs to [Grafana LGTM](https://github.com/grafana/docker-otel-lgtm),
or any other OpenTelemetry collector that accepts OTLP over HTTP. Set its
address in `.env`, or in `.env.docker` for Docker:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://192.168.1.10:4318
```

This is the only switch: telemetry is on when the address is set, and off when
it is not. Use port 4318 (OTLP over HTTP), not Grafana's own port 3000 or the
gRPC port 4317. For a collector that needs a login, set
`OTEL_EXPORTER_OTLP_HEADERS`.

In Grafana, look under Explore: Tempo has one trace per request, with the
account and the result; Loki has the log lines, each linked to its trace. Audio
requests are in the trace of the `POST /api/media` that made their address.
A call to a Cast or DLNA device is a span inside the request that made it, such
as `dlna SetAVTransportURI` or `cast LOAD`, with the device and how long it took
to answer. A playback request that failed carries the error code in
`error.type`, and its log line says what the device answered.
Tokens, passwords and request bodies are not sent. Account names are, and log
lines can contain file names.

There are two services: `node-mp3stream` (change the name with
`OTEL_SERVICE_NAME`) and `jsmusicdb`. The second is what JSMusicDB reports to
this server about itself, such as errors, failed requests and playback that
stalls. Those requests are in the same trace as the work of the server. Only
this server needs to reach the collector, not the browser.

For example, everything that went wrong with playback in the app, in Loki:

```
{service_name="jsmusicdb"} | problem_kind="playback"
```

## Plugins

JSMusicDB can be extended with plugins. node-mp3stream stores and serves them;
it never runs their code. The app runs it in the browser of everyone who signs
in.

> **A plugin can do anything the app can do, for everyone who signs in to this
> server**, including using their Last.fm and ListenBrainz accounts. Only
> install plugins you have read or whose author you trust.

Only accounts that may manage plugins can install, enable, disable or remove
them. New accounts and accounts that existed before plugin support may not.
Give an account the right with `pnpm users plugins <name> on` (in Docker:
`docker exec -it <container> pnpm users plugins <name> on`). The right is
checked on every request, so `off` takes effect at once. Other accounts only
see enabled plugins.

Install plugins from JSMusicDB's preferences, or from the command line:

```sh
pnpm plugins install <file.zip>    # a new plugin starts disabled
pnpm plugins enable <id>
pnpm plugins disable <id>
pnpm plugins remove <id>
pnpm plugins list
```

A plugin is a zip of at most 5 MiB with a `plugin.json` manifest at its root.
It may unpack to at most 20 MiB in 200 entries, and hold only `.js`, `.css`,
`.json`, `.svg`, `.png`, `.webp`, `.woff2`, `.txt` and `.md` files. A rejected
zip is reported with every problem found.

An update keeps the plugin's enabled state. The previous version's files stay
for an hour, for apps that loaded the list just before the update.

Plugins are kept in `public/data/plugins`, in the same volume as the database,
so they survive an image update. Their files are served without a token from
`/plugins/<id>/<version>/…`, and only while the plugin is enabled, so a plugin
must not contain secrets. Open apps are told about every change through the
`plugins.changed` event, also when the change was made from the command line.

## Uploads

Accounts that may upload add files to the collection from JSMusicDB: files
dropped on the app that are not in the collection yet, or a better copy of a
track that is. New accounts and accounts that existed before upload support
may not upload. Give an account the right with `pnpm users uploads <name> on`
(in Docker: `docker exec -it <container> pnpm users uploads <name> on`).

An upload is sent to a staging folder, `public/data/secure/uploads/staging`,
outside the music folder. When the user saves it, the server:

1. writes the details JSMusicDB found into the tags of its own copy, the way
   foobar2000 writes them, and only into tags that are empty. The user's own
   files are never changed. It then reads the tags back with the scanner's
   `mutagen`, so a tag the scan would miss stops the upload. ReplayGain that
   JSMusicDB measured is written with its peaks (`REPLAYGAIN_TRACK_GAIN`,
   `REPLAYGAIN_TRACK_PEAK` and the album's); a file that has its own gain
   keeps that gain and its peak. A replacement takes the collection's
   details, but fills ReplayGain the same way: only where the file has none.
   JSMusicDB uses this to save ReplayGain it measured for collection files,
   by sending the same file back as its own replacement.
2. names the files with the naming scheme, a foobar2000 title formatting
   pattern that is set in JSMusicDB's preferences. The default is
   `%album artist%/%album artist% - %album%/%album artist% - %album% - $ifgreater(%totaldiscs%,1,%discnumber%.,)$num(%tracknumber%,2) - %title%`.
3. moves them into the music folder and scans only the folders it changed;
   the rest of `node-music.v2.json` stays as it was. The scan ends with a
   lookup of MusicBrainz IDs for new artists and albums. One scan runs at a time:
   a scan asked for while one runs waits, and waiting folder scans join.
   Scans still to do are kept in `scan-pending.json` in `MUSICDB`, and the
   server finishes them when it starts, so a restart during a scan loses
   nothing. Committing files the server has already scans their folders too.

A name that is taken gets ` (2)`, so another copy of a track in the
collection goes next to it. When the user chooses to overwrite
(`"overwrite": true` in the commit), the upload takes the name instead, and
the file there is moved to `replaced/` and kept for 30 days: nothing is ever
deleted. It
remembers the SHA-256 of every file it took in, so the same file is not
uploaded twice. A replacement goes next to the file it replaces, with that
file's name and its own extension. The old file moves to
`public/data/secure/uploads/replaced` and is removed after 30 days; getting it
back is done by hand. Uploads that are not saved are removed after 24 hours.

To see the replaced files, or remove them before the 30 days are up:

```
pnpm uploads replaced                       # lists them, with their size
pnpm uploads clean                          # removes all of them; asks first
pnpm uploads clean --older-than 7           # only those replaced more than 7 days ago
pnpm uploads clean --yes                    # does not ask
```

In Docker: `docker exec -it <container> pnpm uploads clean`.

`UPLOADS_DIR` and `UPLOAD_MAX_FILE_SIZE` are described under [Configuration](#configuration).

Uploads take MP3, FLAC, M4A and Ogg Vorbis files, the types the scanner reads,
with their cue sheets and cover art. A cue sheet's album is scanned as one
track per cue track, each playing its part of the file.

## Credits

node-mp3stream is made by [Lucien Immink](https://github.com/lucienimmink), with the help of:

- [@Gary0302](https://github.com/Gary0302): closing audio early, such as by skipping a track, is
  no longer logged as a read error ([#397](https://github.com/lucienimmink/node-mp3stream/issues/397),
  [#398](https://github.com/lucienimmink/node-mp3stream/pull/398)).

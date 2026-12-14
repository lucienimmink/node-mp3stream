# Node MP3-Stream

A simple mp3 streamer/webserver written in TypeScript with Hono. Run the server with [Node.js](https://nodejs.org/en/). Library scanning also requires Python 3 and the `mutagen` Python package (`python -m pip install mutagen`); the Docker image installs these scanner requirements.
To play music please browse to [JSMusicDB](https://www.jsmusicdb.com) and provide credentials as you setup using the instructions below.

## Install

`git clone https://github.com/lucienimmink/node-mp3stream.git` or download [this file](https://github.com/lucienimmink/node-mp3stream/archive/master.zip)

then

`pnpm install --frozen-lockfile`

## Run

`pnpm start`

The JWT signing key is generated and persisted in `public/data/secure/jwt-secret`.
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
pnpm users add <name>              # asks for the password and whether the account may install plugins
pnpm users plugins <name> on|off   # allow or forbid installing and managing plugins later
pnpm users list
```

After signing in, build the music database with `POST /rescan`.

## About SSL

In `config.json` you can point to the certificate and the key used for SSL. Please update the paths manually. Most likely these files can only be read by the root user, if so restart the app as root.
You have to make sure that the cert and key are up-to-date and valid.

## Docker

Included is a dockerfile to create and run a containerized version of node-mp3stream.

Build the container by issuing the command
`pnpm run docker:build`

To run it deamonized
`pnpm run docker:run`
Please refer to the `package.json` to alter settings like the port and music volume.

Then add your first account inside the running container:
`docker exec -it <container> pnpm users add <name>`

### volumes

Create named volume that you mount, for example:

```yaml
docker volume create \
--driver local \
--opt type=cifs \
--opt device=//<network-device-ip-folder> \
--opt o=user=<your-user>,password=<your-pw> \
<volume-name>
```

where `<volume-name>` should be `music-share`, if you mount a local folder it looks like this:

```yaml
docker volume create \
--driver local \ 
--opt type=none \
--opt device=//c/Users/<user name>/... \
--opt o=bind \
<volume-name>
```

Do this for both `music-share` and `data` and afterward just run `pnpm run docker:run`; happy streaming!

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

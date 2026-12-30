# Docker

[← README](../README.md)

- [Docker Compose](#docker-compose)
- [Without root](#without-root)
- [Synology](#synology)
- [UGREEN](#ugreen)
- [docker run](#docker-run)
- [Build the image](#build-the-image)

The published image, `jsmusicdb/node-mp3stream:latest`, is for Intel and AMD
(`linux/amd64`) and for 64-bit ARM (`linux/arm64`), such as many NASes and a
Raspberry Pi 3 or newer with a 64-bit system. Docker picks the right one by
itself. There is none for 32-bit ARM, as Node.js no longer has an image for it.

## Docker Compose

This is the recommended way. In a new folder, put
[compose.example.yaml](../compose.example.yaml) as `compose.yaml` and
[.env.docker.example](../.env.docker.example) as `.env.docker`, and make the folder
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

## Without root

The `user` in `compose.yaml` keeps the server from running as root. It must be
able to read the music, and to write the data folder (and the music folder, for
uploads). The container has only the group you give there, not the user's other
groups. A volume you mount at `/app/logs` must be writable for the user too.

If the container ran as root before, stop it and give the data to the user
first: `sudo chown -R <uid>:<gid> <data folder>`.

With `docker run` the same is `--user <uid>:<gid> --cap-drop ALL --security-opt
no-new-privileges`. An image run without a user runs as root.

## Synology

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

## UGREEN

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

## docker run

Create the settings with `cp .env.docker.example .env.docker`, and change them
where needed. They stay out of the image: the container gets them when it
starts. Earlier images had `.env.docker` inside them.

`pnpm run docker:run` starts the server with those settings; see `package.json`
for the port and the volumes. To play on devices on your network, run the
container with `--network host`; see [Remote playback](REMOTE-PLAYBACK.md). Then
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

## Build the image

`pnpm run docker:build` builds it for both platforms, and `pnpm run docker:push`
publishes them under the one name. That needs Docker's containerd image store,
which keeps images for several platforms, and QEMU to run the other platform's
build steps: `docker run --privileged --rm tonistiigi/binfmt --install arm64`.
To build only for your own machine:
`docker build -t jsmusicdb/node-mp3stream:latest .`

The packages are installed in a build step of their own, without those for
development, and are one layer of the image. A release that changes only the
server itself keeps that layer, so an update downloads about 1 MB. pnpm is in
the image for the commands, such as `pnpm users`.

# Plugins

[← README](../README.md)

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

# Accounts and sign-in

[← README](../README.md)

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

In Docker, put `docker exec -it <container>` in front of each command.

## Keys and tokens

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

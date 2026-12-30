# HTTPS

[← README](../README.md)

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

[Remote playback](REMOTE-PLAYBACK.md) devices skip the proxy and fetch music over
HTTP from the server's port.

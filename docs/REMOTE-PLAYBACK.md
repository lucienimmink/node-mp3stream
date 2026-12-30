# Remote playback

[← README](../README.md)

- [Settings](#settings)
- [Your network](#your-network)
- [Playing on another JSMusicDB app](#playing-on-another-jsmusicdb-app)
- [Following another JSMusicDB app](#following-another-jsmusicdb-app)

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

## Settings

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

## Your network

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
  [compose.example.yaml](../compose.example.yaml), or `docker run --network host`
  (in place of `-p 16882:16882`), and set `RENDERER_BASE_URL` to the host's address.

Cast devices whose volume is fixed, such as a TV streamer, report no volume
control; their volume is the TV's.

## Playing on another JSMusicDB app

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

The app that plays goes on while the server restarts. The server keeps what it
played in `public/data/secure/playback-sessions.json`, and goes on with it when
the app is back, so the one that controls it follows it again. An app that
restarted too plays nothing any more: the server lets go of it after 30 seconds.
Cast and DLNA devices are not kept: they stop after the track they play.

A player that says it can, such as the DAC player on a shared device, also gets
how the music should sound: the ReplayGain, balance and equalizer of the app
that controls it. The server keeps the last of it while the music plays,
and sends it with every track it starts there. Every other device plays as it
did.

The DAC player also says whether it has its DAC to itself or shares it with other
programs, and an app can change that. The player remembers it, not the server.

## Following another JSMusicDB app

An app can also follow what another one plays of its own: it shows the track,
the queue and the position, presses the buttons of that app, and adds albums to
its queue when that app is new enough to take them. The music
stays with the app that plays, which also scrobbles it, and goes on when the
one that follows goes away. The same apps take part, with the same preference
and for the same account only. The server passes the commands on and keeps the
latest of what each app plays, in memory only.

# The collection and its art

[← README](../README.md)

## The collection

[scanner.py](https://github.com/lucienimmink/scanner.py) 3 writes the
collection to `MUSICDB` as `node-music.v2.json`, in format 2; the server
serves it as `/data/node-music.v2.json`, with `Cache-Control: private,
max-age=0`. It names every file in your library, so it needs the token of a
signed-in account, as the API does; without one the answer is a 401. An app has
to send it: JSMusicDB does from 5.14.1 on, and the player for a DAC always did.
Album art in `/data/cache` stays open to everyone, as devices that play music
fetch it too. JSMusicDB's previous major reads `node-music.json` and shows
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
[scanner.py documentation](https://github.com/lucienimmink/scanner.py/blob/main/docs/MUSICBRAINZ-IDS.md).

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

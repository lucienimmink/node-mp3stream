# Plan: node-mp3stream 7.0.0 with scanner.py 3

Status: done, apart from the release. Part of the move to format 2 described in scanner.py's
`fileformat-plan.md`. Implements API spec 7.0.0 (see the spec repository's
`fileformat-v2-plan.md`).

## Why

scanner.py 3.0.0 writes `node-music.v2.json` in a new format, scans only
the folders that changed, and looks up missing MusicBrainz IDs after each
scan. node-mp3stream never parses the collection, so most of the format
change passes it by. What does reach it:

- the scanner's version, pinned in `package.json`
- the file name, which the cache headers match
- what the scanner writes to `progress.txt` while it looks up IDs
- a new way the scanner can end: another scan holds its lock
- a new action, a lookup without a scan

## What changes

### The scanner version (`package.json`)

`"scanner.py": "3.0.1"` (today `2.5.2`): 3.0.1 is the first version that
exits with 75 for a held lock. The scanner now keeps
`.scanner-state.json` and `.scanner.lock` in `MUSICDB`, next to the
collection.

- `denySecureFiles` (`src/middleware/denySecureFiles.ts`): deny
  `/data/.scanner-state.json` and `/data/.scanner.lock`, and
  `scan-pending.json` while at it. The state holds every folder and file
  name in the library, and the lock the host name and process ID. The
  middleware only denies two directories (`public/data/secure` and
  `public/data/plugins`), so add a list of denied files next to
  `deniedRoots`, resolved the same way.
- `/data/node-music.json` stays on disk after the upgrade, from the last
  2.x scan, and would be served, stale. Remove it on start when
  `node-music.v2.json` exists, or leave it and say so in the README.
  Removing is better: an old JSMusicDB then gets a clear 404 instead of an
  old collection.
- `.node-music.json` (the `{}` in the repository root): nothing in the
  repository refers to it. Remove it.

### Cache headers (`src/app.ts`)

The two middlewares that send `max-age=0` and skip the one-year immutable
cache match `requestPath.endsWith("/node-music.json")`. Match
`/node-music.v2.json` instead. Without that, browsers and the service
worker would keep the first collection they loaded for a year.

### Progress (`src/modules/libraryScan.ts`)

`progress.txt` now holds, in order:

| Text | Means |
| --- | --- |
| `0` … `99` | Scanning |
| `100` | Scan done; the collection is written |
| `lookup:0` … `lookup:99` | Looking up MusicBrainz IDs |
| `100` | Done |

Today any value but `100` reads as `scanning`, and `progress` passes the raw
text on, so clients would see `scanning` with `lookup:42`.

- `ScanStatus` gets `looking-up`.
- `getLibraryScanProgress` reads `lookup:<n>` as
  `{ status: "looking-up", progress: n }`, a number. Plain numbers stay
  `scanning`.
- A `100` between the phases is reported as `scanning` with `100` while the
  scanner process still runs: `ready` comes only when it ends.
- The SSE event `library.scan-progress` carries the same values.

### A scan the lock blocks

Only one scan of a destination runs at a time. The scanner keeps a lock
file, and a second scan stops with an error. node-mp3stream already runs one
scanner at a time, but a scan started elsewhere can hold the lock: a cron
job on the NAS, or a desktop scan over SMB to the same `MUSICDB`.

scanner.py 3.0.0 exits with 1 for that, the same as for a failed scan, so
node-mp3stream would report `error` and lose the scan it wanted to run,
such as the `--only` scan after an upload. From 3.0.1 the scanner exits with
75 (`EX_TEMPFAIL`) for a held lock, so pin 3.0.1 or later. Then:

- On exit 75, keep the scan as pending (`saveOutstanding` already persists
  it), log "Another scan of the library is running; trying again in a
  minute", and start it again after 60 seconds.
- Report `scanning` with no progress while waiting, not `error`.
- Give up after an hour (the other scan's lock goes stale after 24 hours),
  and then report `error`.


### `POST /lookup`

New route, `startMusicBrainzLookup`, as the spec describes.

- Runs the scanner with `--lookup-only` (plus `MUSICPATH` and
  `--destpath`).
- Answers `202`, as `/rescan`.
- Shares the queue in `libraryScan.ts`. Add a third kind of work next to
  "the library" and "folders": `lookup`. Rules:
  - A lookup during a scan waits for it.
  - A lookup during a scan's own lookup pass, or with a lookup waiting, is
    dropped: the scan's pass does the same work.
  - A scan asked for during a lookup waits for it, as now.
  - A waiting full scan makes a waiting lookup unnecessary: drop it.
- `scan-pending.json` remembers a waiting lookup across a restart:
  `{ "lookup": true }`.
- Status `looking-up` from the start, never `scanning`.

### Upload flow

Unchanged. Uploads run `--only <folder>`, which scanner 3 still has; the
scanner keeps the rest of the collection from its state file. A scan after
an upload now ends with a lookup for the new artists and albums: a few
seconds, as they are new.

`replaces` in a commit is a path relative to the music folder. JSMusicDB
puts that path together from the album's `folder` and the track's `file`
(through MusicDBCore), the same path as format 1's `path`. Nothing changes
here, but test a replacement against a format 2 collection.

### Generated API code

Update the `api-spec` submodule to spec 7.0.0 and run
`scripts/generate-openapi.mjs`. Add `startMusicBrainzLookup` to
`src/openapi/registry.ts`, so `test/contract/openapi.test.ts` checks it.

## Tests

- `test/unit/library-scan.test.ts`:
  - `lookup:42` reads as `looking-up` with progress `42`
  - `100` then `lookup:0` while the process runs stays out of `ready`
  - exit 75 keeps the scan pending and starts it again
  - the queue rules for lookups above
  - the scanner is started with `--lookup-only` for `POST /lookup`
- `test/integration/app.test.ts`: the fixture writes `node-music.v2.json`;
  `/data/node-music.v2.json` has `max-age=0`; `/data/.scanner-state.json`
  is denied; `POST /lookup` answers `202`, and `401` without a token.

## Documentation

README:

- The collection is `node-music.v2.json`; scanner.py 3 is required.
- A scan ends with a MusicBrainz lookup; `POST /lookup` starts one on its
  own. The first scan with scanner 3 parses every file, and its lookup can
  take up to about 50 minutes for a large library; the library is usable
  before the lookup ends.
- The scan section (around line 200) says "the rest of `node-music.json`
  stays as it was": update the name.
- A reverse proxy that compresses JSON makes the collection several times
  smaller to download.

## Release

node-mp3stream 7.0.0, released together with JSMusicDB's next major, after
spec 7.0.0 and scanner.py 3.0.x. An old JSMusicDB on 7.0.0 gets a 404 for
`node-music.json` and shows "music data file not found".

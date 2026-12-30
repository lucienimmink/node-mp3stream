# Uploads

[← README](../README.md)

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

`UPLOADS_DIR` and `UPLOAD_MAX_FILE_SIZE` are described under [Configuration](CONFIGURATION.md#plugins-and-uploads).

Uploads take MP3, FLAC, M4A and Ogg Vorbis files, the types the scanner reads,
with their cue sheets and cover art. A cue sheet's album is scanned as one
track per cue track, each playing its part of the file.

#!/usr/bin/env python3
# -*- coding: utf8 -*-
"""Reads and writes the tags of an uploaded file, with the mutagen the
library scanner uses, so what is written is what the next scan reads.

    python3 tags.py read <file>          prints the tags as JSON
    python3 tags.py write <file>         reads {"set": {...}} as JSON from stdin

Tags are written the way foobar2000 writes them, which fooyin also reads:
ID3v2.4 for MP3, Vorbis comments for FLAC and Ogg, and MP4 atoms.
"""

import json
import os
import sys

# the scanner's own copy of mutagen, when it is installed next to this server
HERE = os.path.dirname(os.path.abspath(__file__))
SCANNER = os.path.join(HERE, "..", "..", "node_modules", "scanner.py")
if os.path.isdir(os.path.join(SCANNER, "mutagen")):
    sys.path.insert(0, SCANNER)

from mutagen.flac import FLAC  # noqa: E402
from mutagen.id3 import ID3, ID3NoHeaderError, TALB, TCON, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK, TXXX, UFID  # noqa: E402
from mutagen.mp3 import MP3  # noqa: E402
from mutagen.mp4 import MP4, MP4FreeForm  # noqa: E402
from mutagen.oggvorbis import OggVorbis  # noqa: E402

FIELDS = (
    "title",
    "artist",
    "albumArtist",
    "album",
    "year",
    "genre",
    "disc",
    "totalDiscs",
    "track",
    "totalTracks",
    "releaseMbid",
    "artistMbid",
    "recordingMbid",
    "trackGain",
    "albumGain",
    "trackPeak",
    "albumPeak",
)

VORBIS = {
    "title": "TITLE",
    "artist": "ARTIST",
    "albumArtist": "ALBUM ARTIST",
    "album": "ALBUM",
    "year": "DATE",
    "genre": "GENRE",
    "disc": "DISCNUMBER",
    "totalDiscs": "TOTALDISCS",
    "track": "TRACKNUMBER",
    "totalTracks": "TOTALTRACKS",
    "releaseMbid": "MUSICBRAINZ_ALBUMID",
    "artistMbid": "MUSICBRAINZ_ARTISTID",
    "recordingMbid": "MUSICBRAINZ_TRACKID",
    "trackGain": "REPLAYGAIN_TRACK_GAIN",
    "albumGain": "REPLAYGAIN_ALBUM_GAIN",
    "trackPeak": "REPLAYGAIN_TRACK_PEAK",
    "albumPeak": "REPLAYGAIN_ALBUM_PEAK",
}
# other spellings that count when reading, as foobar2000 reads them
VORBIS_ALIASES = {
    "albumArtist": ("ALBUMARTIST",),
    "totalDiscs": ("DISCTOTAL",),
    "totalTracks": ("TRACKTOTAL",),
}

ID3_TEXT = {"title": TIT2, "artist": TPE1, "albumArtist": TPE2, "album": TALB, "year": TDRC, "genre": TCON}
ID3_TXXX = {
    "releaseMbid": "MusicBrainz Album Id",
    "artistMbid": "MusicBrainz Artist Id",
    "trackGain": "replaygain_track_gain",
    "albumGain": "replaygain_album_gain",
    "trackPeak": "replaygain_track_peak",
    "albumPeak": "replaygain_album_peak",
}
MB_OWNER = "http://musicbrainz.org"

MP4_TEXT = {"title": "\xa9nam", "artist": "\xa9ART", "albumArtist": "aART", "album": "\xa9alb", "year": "\xa9day", "genre": "\xa9gen"}
MP4_FREEFORM = {
    "releaseMbid": "MusicBrainz Album Id",
    "artistMbid": "MusicBrainz Artist Id",
    "recordingMbid": "MusicBrainz Track Id",
    "trackGain": "replaygain_track_gain",
    "albumGain": "replaygain_album_gain",
    "trackPeak": "replaygain_track_peak",
    "albumPeak": "replaygain_album_peak",
}
ITUNES = "----:com.apple.iTunes:"


def gain(value):
    return "{:.2f} dB".format(float(value))


def peak(value):
    return "{:.6f}".format(float(value))


def split_pair(text):
    """`3/12` as (3, 12)."""
    parts = str(text).split("/")
    first = parts[0].strip()
    second = parts[1].strip() if len(parts) > 1 else ""
    return (first or None, second or None)


def open_file(path):
    extension = os.path.splitext(path)[1].lower()
    if extension == ".mp3":
        return "mp3", MP3(path)
    if extension == ".flac":
        return "flac", FLAC(path)
    if extension == ".ogg":
        return "ogg", OggVorbis(path)
    if extension in (".m4a", ".mp4"):
        return "m4a", MP4(path)
    raise ValueError("Tags of {} files cannot be read".format(extension))


def read_vorbis(song):
    tags = {}
    for field, key in VORBIS.items():
        for name in (key,) + VORBIS_ALIASES.get(field, ()):
            values = song.get(name) if song.tags is not None else None
            if values and str(values[0]).strip():
                tags[field] = str(values[0]).strip()
                break
    # TRACKNUMBER as 3/12
    for field, total in (("track", "totalTracks"), ("disc", "totalDiscs")):
        if field in tags and "/" in tags[field]:
            number, count = split_pair(tags[field])
            tags[field] = number
            if count and total not in tags:
                tags[total] = count
    return tags


def read_id3(song):
    tags = {}
    frames = song.tags
    if frames is None:
        return tags
    for field, frame in ID3_TEXT.items():
        found = frames.getall(frame.__name__)
        if found and str(found[0]).strip():
            tags[field] = str(found[0]).strip()
    for field, frame, total in (("track", "TRCK", "totalTracks"), ("disc", "TPOS", "totalDiscs")):
        found = frames.getall(frame)
        if found and str(found[0]).strip():
            number, count = split_pair(found[0])
            if number:
                tags[field] = number
            if count:
                tags[total] = count
    for field, description in ID3_TXXX.items():
        for frame in frames.getall("TXXX"):
            if frame.desc.lower() == description.lower() and frame.text and str(frame.text[0]).strip():
                tags[field] = str(frame.text[0]).strip()
                break
    for frame in frames.getall("UFID"):
        if frame.owner == MB_OWNER and frame.data:
            tags["recordingMbid"] = frame.data.decode("ascii", "replace")
    return tags


def read_mp4(song):
    tags = {}
    atoms = song.tags or {}
    for field, atom in MP4_TEXT.items():
        if atoms.get(atom) and str(atoms[atom][0]).strip():
            tags[field] = str(atoms[atom][0]).strip()
    for field, atom, total in (("track", "trkn", "totalTracks"), ("disc", "disk", "totalDiscs")):
        if atoms.get(atom):
            number, count = atoms[atom][0]
            if number:
                tags[field] = str(number)
            if count:
                tags[total] = str(count)
    for field, name in MP4_FREEFORM.items():
        for key in atoms.keys():
            if key.lower() == (ITUNES + name).lower() and atoms[key]:
                tags[field] = bytes(atoms[key][0]).decode("utf-8", "replace").strip()
                break
    return tags


def read(path):
    kind, song = open_file(path)
    if kind == "mp3":
        tags = read_id3(song)
    elif kind == "m4a":
        tags = read_mp4(song)
    else:
        tags = read_vorbis(song)
    info = song.info
    return {
        "tags": tags,
        "codec": kind,
        "bitrate": getattr(info, "bitrate", None),
        "samplerate": getattr(info, "sample_rate", None),
        "length": getattr(info, "length", None),
    }


def text(field, value):
    if field in ("trackGain", "albumGain"):
        return gain(value)
    if field in ("trackPeak", "albumPeak"):
        return peak(value)
    return str(value)


def write_vorbis(song, values):
    if song.tags is None:
        song.add_tags()
    for field, value in values.items():
        for alias in VORBIS_ALIASES.get(field, ()):
            if alias in song:
                del song[alias]
        song[VORBIS[field]] = text(field, value)
    song.save()


def write_id3(path, values):
    try:
        frames = ID3(path)
    except ID3NoHeaderError:
        frames = ID3()
    current = read_id3(type("Song", (), {"tags": frames})())
    for field, frame in ID3_TEXT.items():
        if field in values:
            frames.setall(frame.__name__, [frame(encoding=3, text=[str(values[field])])])
    for field, frame, total in (("track", TRCK, "totalTracks"), ("disc", TPOS, "totalDiscs")):
        if field in values or total in values:
            number = values.get(field, current.get(field))
            count = values.get(total, current.get(total))
            if number is not None:
                pair = "{}/{}".format(number, count) if count else str(number)
                frames.setall(frame.__name__, [frame(encoding=3, text=[pair])])
    for field, description in ID3_TXXX.items():
        if field in values:
            for old in [f for f in frames.getall("TXXX") if f.desc.lower() == description.lower()]:
                frames.delall("TXXX:" + old.desc)
            frames.add(TXXX(encoding=3, desc=description, text=[text(field, values[field])]))
    if "recordingMbid" in values:
        frames.delall("UFID:" + MB_OWNER)
        frames.add(UFID(owner=MB_OWNER, data=str(values["recordingMbid"]).encode("ascii")))
    frames.save(path, v2_version=4)


def write_mp4(song, values):
    if song.tags is None:
        song.add_tags()
    atoms = song.tags
    current = read_mp4(song)
    for field, atom in MP4_TEXT.items():
        if field in values:
            atoms[atom] = [str(values[field])]
    for field, atom, total in (("track", "trkn", "totalTracks"), ("disc", "disk", "totalDiscs")):
        if field in values or total in values:
            number = int(values.get(field, current.get(field)) or 0)
            count = int(values.get(total, current.get(total)) or 0)
            atoms[atom] = [(number, count)]
    for field, name in MP4_FREEFORM.items():
        if field in values:
            atoms[ITUNES + name] = [MP4FreeForm(text(field, values[field]).encode("utf-8"))]
    song.save()


def write(path, values):
    unknown = [field for field in values if field not in FIELDS]
    if unknown:
        raise ValueError("Unknown fields: {}".format(", ".join(unknown)))
    kind, song = open_file(path)
    if kind == "mp3":
        write_id3(path, values)
    elif kind == "m4a":
        write_mp4(song, values)
    else:
        write_vorbis(song, values)
    return read(path)


def main(argv):
    if len(argv) != 3 or argv[1] not in ("read", "write"):
        print(__doc__, file=sys.stderr)
        return 2
    try:
        if argv[1] == "read":
            result = read(argv[2])
        else:
            result = write(argv[2], json.load(sys.stdin).get("set", {}))
    except Exception as error:  # reported to the server, which says why
        print(json.dumps({"error": "{}: {}".format(type(error).__name__, error)}))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

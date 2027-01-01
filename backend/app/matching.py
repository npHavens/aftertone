"""Decide whether a catalog search result is the song Gemini proposed for a description."""

import re
import unicodedata
from typing import Literal

# Where one artist's name ends and the next begins in a catalog credit. Spotify tracks list
# artists joined with ", " (see Providers.track_shape), and Apple Music credits collaborations as
# "A & B" or "A feat. B".
ARTIST_SEPARATOR = re.compile(r"\s*,\s*|\s+&\s+|\s+(?:feat\.?|ft\.?|featuring)\s+", re.IGNORECASE)
# A proposed credit is split only before a featured artist. Its "," and "&" usually belong to one
# name, such as "Earth, Wind & Fire", whose parts must not match other artists.
FEATURING = re.compile(r"\s+(?:feat\.?|ft\.?|featuring)\s+", re.IGNORECASE)
# A note a catalog appends to a title, after " - " or in trailing brackets.
TITLE_NOTE = re.compile(r"\s+-\s+([^()\[\]]+)$|\s*[(\[]([^()\[\]]*)[)\]]$")
# Notes that describe a release or credit rather than a different recording: remasters, years,
# mono or stereo, single or album versions, radio edits and featured artists. Live notes are
# LIVE_NOTE's; anything else, such as Demo, Instrumental, Acoustic, Remix or "Parts 6-9", stays
# part of the title.
RELEASE_NOTE = re.compile(
    r"(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?(?:\s+version)?|\d{4}"
    r"|(?:mono|stereo)(?:\s+version)?|(?:single|album|radio)\s+version|radio\s+edit"
    r"|(?:feat\.?|ft\.?|featuring|with)\s+.+",
    re.IGNORECASE,
)
# A note that marks a live recording: "Live", "Live Version", "Live 1991", or where it was
# recorded, such as "Live at Wembley". "Live Demo" or "Live Acoustic" is another kind of recording.
LIVE_NOTE = re.compile(
    r"live(?:\s+(?:version|recording)|\s+\d{4}\b.*|\s+(?:at|from|in|on)\s+.+)?", re.IGNORECASE
)


def normalize(text: str) -> str:
    """Return text without case, accents, punctuation or extra spaces, with "&" as "and"."""
    decomposed = unicodedata.normalize("NFKD", text)
    unaccented = "".join(char for char in decomposed if not unicodedata.combining(char))
    words = re.sub(r"[^\w\s]", "", unaccented.casefold().replace("&", " and "))
    return " ".join(words.split())


def names(credit: str, separator: re.Pattern[str]) -> set[str]:
    """Return the normalized credit, both as a whole and as each name the separator splits off."""
    found = {normalize(credit), *(normalize(name) for name in separator.split(credit))}
    found.discard("")
    return found


def title_parts(title: str) -> tuple[str, bool]:
    """Return the normalized title without its release notes and Live note, and if it had one.

    "Africa (Live) - 2009 Remaster" is ("africa", True). Notes are read from the end, so the
    first one that is neither stops the reading and stays part of the title.
    """
    title = title.strip()
    live = False
    while note := TITLE_NOTE.search(title):
        text = (note.group(1) or note.group(2) or "").strip()
        if not live and LIVE_NOTE.fullmatch(text):
            live = True
        elif not RELEASE_NOTE.fullmatch(text):
            break
        title = title[: note.start()].rstrip()
    return normalize(title), live


def recording_match(
    proposed_artist: str, proposed_title: str, track_artist: str, track_title: str
) -> Literal["same", "live"] | None:
    """Return how a catalog track matches the proposed song: as it, as a live recording, or not.

    The catalog's top search result is often a different song, a cover or a karaoke version, and
    putting it in the playlist instead would be a silent substitution. So the titles must be the
    same apart from release notes, such as " - Remastered 2009" or "(feat. ...)", and one artist
    must appear in both credits. Case, accents, punctuation and "&" versus "and" don't count as
    differences. A track marked Live is "live" when the proposal isn't; the caller takes it only
    when no track is "same". A proposal marked Live never matches a track that isn't.
    """
    title, live = title_parts(proposed_title)
    track_title, track_live = title_parts(track_title)
    if not title or title != track_title or (live and not track_live):
        return None
    proposed = names(proposed_artist, FEATURING)
    if proposed.isdisjoint(names(track_artist, ARTIST_SEPARATOR)):
        return None
    return "same" if live == track_live else "live"

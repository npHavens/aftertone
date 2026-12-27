"""Decide whether a catalog search result is the song Gemini proposed for a description."""

import re
import unicodedata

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
# mono or stereo, single or album versions, radio edits and featured artists. Anything else,
# such as Live, Demo, Instrumental, Acoustic, Remix or "Parts 6-9", stays part of the title.
RELEASE_NOTE = re.compile(
    r"(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?(?:\s+version)?|\d{4}"
    r"|(?:mono|stereo)(?:\s+version)?|(?:single|album|radio)\s+version|radio\s+edit"
    r"|(?:feat\.?|ft\.?|featuring|with)\s+.+",
    re.IGNORECASE,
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


def base_title(title: str) -> str:
    """Return the normalized title without the release notes catalogs append to it."""
    title = title.strip()
    while note := TITLE_NOTE.search(title):
        text = (note.group(1) or note.group(2) or "").strip()
        if not RELEASE_NOTE.fullmatch(text):
            break
        title = title[: note.start()].rstrip()
    return normalize(title)


def track_matches(
    proposed_artist: str, proposed_title: str, track_artist: str, track_title: str
) -> bool:
    """Return whether a catalog track is the proposed song.

    The catalog's top search result is often a different song, a cover, a live take or a karaoke
    version, and putting it in the playlist instead would be a silent substitution. So the titles
    must be the same apart from release notes, such as " - Remastered 2009" or "(feat. ...)", and
    one artist must appear in both credits. Case, accents, punctuation and "&" versus "and" don't
    count as differences.
    """
    title = base_title(proposed_title)
    if not title or title != base_title(track_title):
        return False
    proposed = names(proposed_artist, FEATURING)
    return not proposed.isdisjoint(names(track_artist, ARTIST_SEPARATOR))

"""Decide whether a catalog search result is the song Gemini proposed for a description."""

import re
import unicodedata
from typing import Literal

# Where one artist's name ends and the next begins in a catalog credit. Spotify tracks list
# artists joined with ", " (see spotify_artists in catalog.py), and Apple Music credits
# collaborations as "A & B" or "A feat. B".
ARTIST_SEPARATOR = re.compile(r"\s*,\s*|\s+&\s+|\s+(?:feat\.?|ft\.?|featuring)\s+", re.IGNORECASE)
# A proposed credit is split only before a featured artist. Its "," and "&" usually belong to one
# name, such as "Earth, Wind & Fire", whose parts must not match other artists.
FEATURING = re.compile(r"\s+(?:feat\.?|ft\.?|featuring)\s+", re.IGNORECASE)
# A note a catalog appends to a title: the text after its last " - ", or in trailing brackets.
# Reading one note at a time keeps "Live at Wembley - Demo" from passing as one Live note.
TITLE_NOTE = re.compile(r"\s+-\s+((?:(?!\s+-\s+)[^()\[\]])+)$|\s*[(\[]([^()\[\]]*)[)\]]$")
# Notes that describe a release or credit rather than a different recording: remasters, years,
# mono or stereo, single or album versions, radio edits and featured artists. Live notes are
# LIVE_NOTE's; anything else, such as Demo, Instrumental, Acoustic, Remix or "Parts 6-9", stays
# part of the title.
RELEASE = (
    r"(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?(?:\s+version)?|\d{4}"
    r"|(?:mono|stereo)(?:\s+version)?|(?:single|album|radio)\s+version|radio\s+edit"
    r"|(?:feat\.?|ft\.?|featuring|with)\s+.+"
)
RELEASE_NOTE = re.compile(RELEASE, re.IGNORECASE)
# Words that make a Live note another kind of recording, such as "Live Demo" or
# "Live 1982 Acoustic".
OTHER_RECORDING = r"demo|acoustic|unplugged|instrumental|remix|karaoke"
# A note that marks a live recording: "Live", "Live Version", "Live, 1985", where or with whom
# it was recorded, such as "Live at Wembley", and a release note after a slash, as in
# "Live / 2011 Remaster".
LIVE_NOTE = re.compile(
    rf"(?!.*\b(?:{OTHER_RECORDING})\b)"
    r"live(?:\s+(?:version|recording)|,?\s+\d{4}\b.*|\s+(?:at|from|in|on|with)\s+.+)?"
    rf"(?:\s*/\s*(?:{RELEASE}))?",
    re.IGNORECASE,
)
# Live notes that don't say which performance, so any live recording answers them.
ANY_LIVE = {"live", "live version", "live recording"}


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


def title_parts(title: str) -> tuple[str, str | None]:
    """Return the normalized title without its release notes and Live note, and that Live note.

    "Africa (Live at Wembley) - 2009 Remaster" is ("africa", "live at wembley"). Notes are read
    from the end, so the first one that is neither stops the reading and stays part of the title.
    """
    title = title.strip()
    live: str | None = None
    while note := TITLE_NOTE.search(title):
        text = (note.group(1) or note.group(2) or "").strip()
        if live is None and LIVE_NOTE.fullmatch(text):
            live = normalize(text)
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
    differences.

    A live recording the proposal didn't ask for is "live", and the caller takes it only when no
    track is "same". That covers a studio proposal, and a proposal for one performance, such as
    "Live at Wembley", answered by another. A proposal marked Live never matches a studio track.
    """
    proposed_base, proposed_live = title_parts(proposed_title)
    track_base, track_live = title_parts(track_title)
    if not proposed_base or proposed_base != track_base:
        return None
    if proposed_live is not None and track_live is None:
        return None
    proposed = names(proposed_artist, FEATURING)
    if proposed.isdisjoint(names(track_artist, ARTIST_SEPARATOR)):
        return None
    if proposed_live == track_live or (proposed_live in ANY_LIVE and track_live is not None):
        return "same"
    return "live"

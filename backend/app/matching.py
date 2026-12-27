"""Decide whether a catalog search result is the song Gemini proposed for a description."""

import re
import unicodedata

# Where one artist's name ends and the next begins. Spotify tracks list artists joined with ", "
# (see Providers.track_shape), and Apple Music credits collaborations as "A & B" or "A feat. B".
ARTIST_SEPARATOR = re.compile(r"\s*,\s*|\s+&\s+|\s+(?:feat\.?|ft\.?|featuring)\s+", re.IGNORECASE)
# Version notes that catalogs append to a title: everything after " - ", such as
# " - Remastered 2009", and trailing bracketed notes, such as "(feat. Billy Ray Cyrus)".
VERSION_SUFFIX = re.compile(r"\s+-\s.*$")
BRACKETED_SUFFIX = re.compile(r"(?:\s*[(\[][^()\[\]]*[)\]])+\s*$")


def normalize(text: str) -> str:
    """Return text without case, accents, punctuation or extra spaces, with "&" as "and"."""
    decomposed = unicodedata.normalize("NFKD", text)
    unaccented = "".join(char for char in decomposed if not unicodedata.combining(char))
    words = re.sub(r"[^\w\s]", "", unaccented.casefold().replace("&", " and "))
    return " ".join(words.split())


def artist_names(credit: str) -> set[str]:
    """Return the normalized artist credit, both as a whole and as each artist named in it.

    The whole credit is kept because some names contain a separator, such as "Simon & Garfunkel".
    """
    names = {normalize(credit), *(normalize(name) for name in ARTIST_SEPARATOR.split(credit))}
    names.discard("")
    return names


def base_title(title: str) -> str:
    """Return the normalized title without the version notes catalogs append to it."""
    return normalize(BRACKETED_SUFFIX.sub("", VERSION_SUFFIX.sub("", title)))


def track_matches(
    proposed_artist: str, proposed_title: str, track_artist: str, track_title: str
) -> bool:
    """Return whether a catalog track is the proposed song.

    The catalog's top search result is often a different song, a cover or a karaoke version,
    and putting it in the playlist instead would be a silent substitution. So the titles must be
    the same apart from version notes, and one artist must appear in both credits. Case,
    accents, punctuation and "&" versus "and" don't count as differences.
    """
    title = base_title(proposed_title)
    if not title or title != base_title(track_title):
        return False
    return not artist_names(proposed_artist).isdisjoint(artist_names(track_artist))

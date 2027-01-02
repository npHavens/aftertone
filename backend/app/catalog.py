"""Spotify and Apple Music catalog replies, validated once where they're read.

Each model lists only the fields the adapters read, with a default for each one a reply may leave
out, and any other field in a reply is ignored. A reply whose own shape doesn't fit, such as an
album lookup without tracks or an ID that isn't text, raises pydantic's ValidationError;
parse_reply() in providers.py reports that as provider_error. The albums, songs and tracks a reply
lists are Items, which parse_items() reads one at a time, so an item that doesn't fit is skipped
instead of failing the reply.
"""

from __future__ import annotations

from typing import Annotated, Any, TypedDict, TypeVar

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints

from .core import ServiceName

# Catalog IDs and names: the adapters use them as keys, in paths and for matching.
Text = Annotated[str, StringConstraints(min_length=1)]
# The albums, songs or tracks a reply lists, unread: parse_items() reads each one on its own.
Items = list[object]
Item = TypeVar("Item")


def first_item(value: object) -> object:
    """Keep only a list's first item, so the ones after it, which aren't read, aren't checked."""
    return value[:1] if isinstance(value, list) else value


# A list of which only the first item is read, such as an album's cover images.
FirstOnly = Annotated[list[Item], BeforeValidator(first_item)]
# The same, for a reply that must have that first item, such as an album lookup.
FirstRequired = Annotated[FirstOnly[Item], Field(min_length=1)]
# Where the next page of an album's tracks is. Providers.request() sends a Spotify URL as it is
# and puts an Apple Music path after the API's host, so anything else would call the wrong URL.
SpotifyNext = Annotated[str, StringConstraints(pattern=r"^https://api\.spotify\.com/")]
AppleNext = Annotated[str, StringConstraints(pattern=r"^/v1/")]


class ProviderTrack(TypedDict):
    """A catalog track as the API returns it.

    The frontend's ProviderTrack in types/index.ts mirrors it; change both together.
    """

    id: str
    title: str
    artist: str
    durationMs: int | None
    url: str | None


class ProviderAlbum(TypedDict):
    """A catalog album and its playable tracks, as the API returns it.

    The frontend's ProviderAlbum in types/index.ts mirrors it; change both together.
    """

    id: str
    service: ServiceName
    title: str
    artist: str
    artworkUrl: str | None
    url: str | None
    tracks: list[ProviderTrack]


class Reply(BaseModel):
    """A part of a catalog reply; fields the adapters don't read are ignored.

    Fields are strict: a value of another type, such as a number for an ID, fails validation
    instead of being converted.
    """

    model_config = ConfigDict(extra="ignore", strict=True)


# Spotify


class SpotifyArtist(Reply):
    """An artist credited on a Spotify album or track."""

    name: str


class SpotifyImage(Reply):
    """A Spotify album's cover image; only the first is read."""

    url: str | None = None


class SpotifyLinks(Reply):
    """A Spotify object's links; spotify is its page in Spotify's web player."""

    spotify: str | None = None


class SpotifyLinkedFrom(Reply):
    """The track a user asked for, when Spotify relinked it to another in their market."""

    id: str | None = None


class SpotifyPlayability(Reply):
    """What a Spotify track says about whether this user can play it."""

    id: str | None = None
    is_playable: bool | None = None
    restrictions: dict[str, Any] | None = None
    linked_from: SpotifyLinkedFrom | None = None

    def plays(self, track_id: str) -> bool:
        """Return whether Spotify will play track_id, or a relinked equivalent, for this user."""
        if self.is_playable is False or self.restrictions:
            return False
        linked_id = self.linked_from.id if self.linked_from else None
        same_track = self.id == track_id or linked_id == track_id
        # Spotify may relink to a playable equivalent in the user's market. Development Mode
        # responses no longer include linked_from, so is_playable is the remaining signal.
        return same_track or self.is_playable is True


def spotify_artists(artists: list[SpotifyArtist]) -> str:
    """Return the credited artists' names as one string, separated by commas."""
    return ", ".join(artist.name for artist in artists)


class SpotifyTrack(SpotifyPlayability):
    """A Spotify track in a search result or an album's track list."""

    id: Text
    name: Text
    artists: list[SpotifyArtist] = []
    duration_ms: int | None = None
    external_urls: SpotifyLinks = SpotifyLinks()

    def playable(self) -> bool:
        """Return whether preflight would accept this track, so it can be offered."""
        return self.plays(self.id)

    def shape(self) -> ProviderTrack:
        """Return the track as the API returns it."""
        return {
            "id": self.id,
            "title": self.name,
            "artist": spotify_artists(self.artists),
            "durationMs": self.duration_ms,
            "url": self.external_urls.spotify,
        }


class SpotifyItems(Reply):
    """The albums or tracks a Spotify reply lists, such as a search's results."""

    items: Items = []


class SpotifyTrackPage(SpotifyItems):
    """A page of an album's SpotifyTracks; next is the following page's URL, if there is one."""

    next: SpotifyNext | None = None


class SpotifyAlbum(Reply):
    """A Spotify album in a search result."""

    id: Text
    name: Text
    artists: list[SpotifyArtist] = []
    images: FirstOnly[SpotifyImage] = []
    external_urls: SpotifyLinks = SpotifyLinks()

    def shape(self) -> ProviderAlbum:
        """Return the album as the API returns it, with no tracks yet."""
        return {
            "id": self.id,
            "service": "spotify",
            "title": self.name,
            "artist": spotify_artists(self.artists),
            "artworkUrl": self.images[0].url if self.images else None,
            "url": self.external_urls.spotify,
            "tracks": [],
        }


class SpotifyAlbumWithTracks(SpotifyAlbum):
    """A Spotify album lookup, with the first page of its tracks."""

    tracks: SpotifyTrackPage


class SpotifyAlbumSearch(Reply):
    """A Spotify album search reply; albums lists SpotifyAlbums."""

    albums: SpotifyItems = SpotifyItems()


class SpotifyTrackSearch(Reply):
    """A Spotify song search reply; tracks lists SpotifyTracks."""

    tracks: SpotifyItems = SpotifyItems()


# Apple Music


class AppleArtwork(Reply):
    """An Apple Music album's artwork; url has {w} and {h} placeholders for the size."""

    url: str | None = None


class AppleAlbumAttributes(Reply):
    """The attributes of an Apple Music album that the app shows."""

    name: Text
    artistName: str = ""
    artwork: AppleArtwork = AppleArtwork()
    url: str | None = None


class AppleAlbum(Reply):
    """An Apple Music album in a search result."""

    id: Text
    attributes: AppleAlbumAttributes

    def shape(self) -> ProviderAlbum:
        """Return the album as the API returns it, with no tracks yet."""
        art = self.attributes.artwork.url
        return {
            "id": self.id,
            "service": "apple-music",
            "title": self.attributes.name,
            "artist": self.attributes.artistName,
            "artworkUrl": art.replace("{w}", "400").replace("{h}", "400") if art else None,
            "url": self.attributes.url,
            "tracks": [],
        }


class ApplePlayAttributes(Reply):
    """The attribute that says whether an Apple Music song can be played: playParams is present."""

    playParams: dict[str, Any] | None = None


class ApplePlayability(Reply):
    """What an Apple Music song says about whether it can be played, as preflight checks it."""

    id: Text
    type: str | None = None
    attributes: ApplePlayAttributes

    def playable(self) -> bool:
        """Return whether preflight would accept this item, so it can be offered."""
        # Album track lists can include music videos, which are not playlist songs.
        return self.type == "songs" and bool(self.attributes.playParams)


class AppleSongAttributes(ApplePlayAttributes):
    """The attributes of an Apple Music song that the app shows."""

    name: Text
    artistName: str = ""
    durationInMillis: int | None = None
    url: str | None = None


class AppleSong(ApplePlayability):
    """An item in an Apple Music song search or an album's track list."""

    attributes: AppleSongAttributes

    def shape(self) -> ProviderTrack:
        """Return the song as the API returns it."""
        return {
            "id": self.id,
            "title": self.attributes.name,
            "artist": self.attributes.artistName,
            "durationMs": self.attributes.durationInMillis,
            "url": self.attributes.url,
        }


class AppleData(Reply):
    """The albums or songs an Apple Music reply lists, such as a search's results."""

    data: Items = []


class AppleTrackPage(AppleData):
    """A page of an album's AppleSongs; next is the following page's path, if there is one."""

    next: AppleNext | None = None


class AppleAlbumRelationships(Reply):
    """What an Apple Music album lookup includes alongside the album."""

    tracks: AppleTrackPage


class AppleAlbumWithTracks(AppleAlbum):
    """An Apple Music album lookup result, with the first page of its tracks."""

    relationships: AppleAlbumRelationships


class AppleAlbumLookup(Reply):
    """An Apple Music album lookup reply; the album is the first item."""

    data: FirstRequired[AppleAlbumWithTracks]


class AppleSearchResults(Reply):
    """The results of an Apple Music search, by type: AppleAlbums and AppleSongs."""

    albums: AppleData = AppleData()
    songs: AppleData = AppleData()


class AppleSearch(Reply):
    """An Apple Music album or song search reply."""

    results: AppleSearchResults = AppleSearchResults()


class AppleStorefront(Reply):
    """A user's Apple Music storefront; its ID, such as "us", goes into catalog paths."""

    id: Text


class AppleStorefronts(Reply):
    """The reply to Apple Music's storefront request; the user's storefront is the first."""

    data: FirstRequired[AppleStorefront]

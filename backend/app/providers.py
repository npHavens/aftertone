"""Spotify and Apple Music: tokens, catalog search, track checks and playlist publishing."""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Coroutine
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any, TypedDict, TypeVar
from urllib.parse import urlparse

import anyio
import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import ec
from pydantic import ValidationError

from .catalog import (
    AppleAlbum,
    AppleAlbumLookup,
    ApplePlayability,
    AppleSearch,
    AppleSong,
    AppleTrackPage,
    ProviderAlbum,
    ProviderTrack,
    Reply,
    SpotifyAlbum,
    SpotifyAlbumSearch,
    SpotifyAlbumWithTracks,
    SpotifyPlayability,
    SpotifyTrack,
    SpotifyTrackPage,
    SpotifyTrackSearch,
)
from .core import (
    Operation,
    Problem,
    PublishPayload,
    Session,
    SessionData,
    Settings,
    Store,
    VerifiedTracks,
)
from .matching import recording_match

logger = logging.getLogger(__name__)

# Seconds a music service request may take, unless the caller sets a shorter limit.
PROVIDER_TIMEOUT_SECONDS = 30
# Spotify Development Mode has no batch track lookup, so preflight checks a few tracks at a time.
VALIDATION_CONCURRENCY = 8
# Apple Music's multi-song lookup takes up to this many IDs in one request.
APPLE_SONG_BATCH = 300
# The most pages of an album's tracks read, so a reply whose next page never ends can't loop.
ALBUM_PAGE_LIMIT = 100
APPLE_SERVER_TOKEN_LIFETIME = 3600
# Server calls use the token at once, so it's reused until five minutes before it expires.
APPLE_SERVER_TOKEN_MIN_REMAINING = 300
# Seconds a track Spotify confirmed playable in an album lookup skips the publish check. A longer
# lifetime would let more tracks that have since become unavailable get past preflight.
VERIFIED_TRACK_LIFETIME = 3600
# MusicKit can't swap a configured token, so each page gets a newly signed origin-limited
# browser token that lasts 30 days; a page left open longer needs a reload. Apple allows
# developer tokens up to six months.
APPLE_BROWSER_TOKEN_LIFETIME = 30 * 86400
# The most characters of a provider's error message that are logged, so one odd response can't
# flood the log.
ERROR_DETAIL_LIMIT = 200
# The fixed words in the paths the adapters call. Any other path segment, such as a catalog or
# playlist ID or Apple's storefront, is logged as "*".
PATH_WORDS = {
    "albums",
    "api",
    "catalog",
    "items",
    "library",
    "me",
    "playlists",
    "search",
    "songs",
    "token",
    "tracks",
    "v1",
}
# Newlines and other control characters, which a provider's message could use to fake log lines.
CONTROL_CHARACTERS = re.compile(r"[\x00-\x1f\x7f]+")
UNCERTAIN_PUBLISH = (
    "Publishing may have partially succeeded. Check your music library before trying a new "
    "publish. This operation will not replay any writes."
)
PREFLIGHT_FAILED = (
    "Track checks failed before anything was written. Review your selection and try again."
)

# A JSON object from Spotify or Apple Music. Catalog replies are read through parse_reply() and
# the items they list through parse_items().
ProviderJSON = dict[str, Any]
# The most places a malformed reply's or item's warning names, so one can't flood the log.
MALFORMED_PLACES_LOGGED = 3
Result = TypeVar("Result")
# The catalog model a reply, or an item it lists, is read as.
Model = TypeVar("Model", bound=Reply)
# A page of an album's tracks, from either service.
TrackPage = TypeVar("TrackPage", SpotifyTrackPage, AppleTrackPage)


class SignedToken(TypedDict):
    """A signed Apple Music developer token and when it expires, as a Unix time."""

    token: str
    expires: int


def unavailable_track() -> Problem:
    """Return the error for a selected track the user's account can no longer play."""
    return Problem("unavailable_track", "A selected track is unavailable. Review your selection.")


def invalid_response() -> Problem:
    """Return the error for a music service response that isn't shaped as expected."""
    return Problem("provider_error", "The music service returned an invalid response.", 502)


def album_pages_exceeded() -> Problem:
    """Return the error for an album whose tracks run past ALBUM_PAGE_LIMIT pages."""
    return Problem("provider_error", "Album track pagination exceeded the safety limit.", 502)


def misfits(error: ValidationError, prefix: tuple[int, ...] = ()) -> str:
    """Return where a reply didn't fit and pydantic's error type for each place, never its values.

    Up to MALFORMED_PLACES_LOGGED places are named, such as tracks (missing) or
    attributes.name (string_type), and the rest are counted. prefix goes before each place, such
    as an item's position in its list.
    """
    details = error.errors(include_url=False, include_input=False)
    places = []
    for detail in details[:MALFORMED_PLACES_LOGGED]:
        place = ".".join(str(part) for part in (*prefix, *detail["loc"])) or "reply"
        places.append(f"{place} ({detail['type']})")
    if len(details) > MALFORMED_PLACES_LOGGED:
        places.append(f"{len(details) - MALFORMED_PLACES_LOGGED} more")
    return ", ".join(places)


def parse_reply(model: type[Model], reply: object, what: str) -> Model:
    """Return a catalog reply read as model, or raise provider_error if it doesn't fit.

    what names the reply in the log, such as "spotify album search". The warning gives where
    the reply didn't fit and why (see misfits()), never its values.
    """
    try:
        return model.model_validate(reply)
    except ValidationError as error:
        logger.warning("Malformed %s reply at %s", what, misfits(error))
        # Not chained: the validation error's message quotes the reply's values, which are
        # catalog content, so a traceback that showed it would put them in the log.
        raise invalid_response() from None


def parse_items(model: type[Model], items: list[object], what: str) -> list[Model]:
    """Return the items a reply lists that fit model, skipping the rest, such as a null item.

    An item that doesn't fit leaves out only itself, as an unplayable one does, instead of
    failing the whole reply. One warning counts the skipped items and says where the first
    didn't fit, such as 1.name (string_type) for the second item, never their values.
    """
    parsed: list[Model] = []
    skipped = 0
    first_misfits = ""
    for position, item in enumerate(items):
        try:
            parsed.append(model.model_validate(item))
        except ValidationError as error:
            if not skipped:
                first_misfits = misfits(error, (position,))
            skipped += 1
    if skipped:
        logger.warning(
            "Skipped %d malformed items in %s reply, the first at %s", skipped, what, first_misfits
        )
    return parsed


async def finish_even_if_cancelled(work: Coroutine[Any, Any, Result]) -> Result:
    """Await work to the end even if the caller is cancelled meanwhile, then pass that on.

    work runs as its own task, so a cancellation doesn't interrupt it, and the caller waits for
    it either way, so it's never left running on its own. A task.cancel() that arrived meanwhile
    is raised once work has finished, in place of its result or error. A cancelled anyio scope,
    which is how Starlette stops a request, reaches the caller at its next await after this.
    """
    task = asyncio.create_task(work)
    cancellation: asyncio.CancelledError | None = None
    while not task.done():
        try:
            # A cancelled anyio scope cancels a waiting task again on every event-loop turn, so
            # without the shield this loop would spin until work finished. Unlike awaiting the
            # task itself, wait() doesn't cancel it when this call is.
            with anyio.CancelScope(shield=True):
                await asyncio.wait([task])
        except asyncio.CancelledError as error:
            cancellation = error
    if cancellation is None:
        return task.result()
    if not task.cancelled():
        # Mark an error as seen, so asyncio doesn't log it as never retrieved.
        task.exception()
    raise cancellation


def joined_text(*parts: object) -> str:
    """Join the parts that are non-empty strings with ": ", skipping anything else."""
    return ": ".join(part for part in parts if isinstance(part, str) and part)


def provider_error_detail(response: httpx.Response) -> str:
    """Return the provider's own message from an error response's JSON body, or "" if none.

    Spotify's API answers {"error": {"status": 403, "message": "..."}}, its accounts service
    {"error": "invalid_grant", "error_description": "..."}, and Apple Music
    {"errors": [{"title": "...", "detail": "..."}]}. Never raises, whatever the body is, and
    returns at most ERROR_DETAIL_LIMIT characters.
    """
    try:
        body = response.json()
    except ValueError:
        # Not JSON, such as an HTML error page or an empty body.
        return ""
    if not isinstance(body, dict):
        return ""
    error = body.get("error")
    errors = body.get("errors")
    if isinstance(error, dict):
        detail = joined_text(error.get("message"))
    elif isinstance(error, str):
        detail = joined_text(error, body.get("error_description"))
    elif isinstance(errors, list) and errors and isinstance(errors[0], dict):
        # Apple can list several errors; the first says enough for the log.
        detail = joined_text(errors[0].get("title"), errors[0].get("detail"))
    else:
        detail = ""
    return CONTROL_CHARACTERS.sub(" ", detail).strip()[:ERROR_DETAIL_LIMIT]


# A Retry-After given in seconds. ASCII digits only, since str.isdigit() also accepts
# characters such as "²" that float() rejects, and at most 9 of them (about 31 years), since
# float() turns hundreds of digits into inf, which a JSON response can't carry.
RETRY_AFTER_SECONDS = re.compile(r"[0-9]{1,9}")


def retry_after_seconds(value: str, now: datetime) -> float | None:
    """Return how many seconds a Retry-After header asks to wait, or None if it doesn't say.

    The header is either a number of seconds, such as "30", or an HTTP date, such as
    "Wed, 21 Oct 2026 07:28:00 GMT", counted from now. A date already past is 0 seconds. An
    empty or unreadable value is None. Never raises.
    """
    if RETRY_AFTER_SECONDS.fullmatch(value):
        return float(value)
    try:
        when = parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    # A date written with "-0000" parses without a time zone, though RFC 5322 means UTC by it.
    # Subtracting one from the time-zone-aware now would raise TypeError.
    if when.tzinfo is None:
        when = when.replace(tzinfo=UTC)
    return max(0.0, (when - now).total_seconds())


def endpoint(url: str) -> str:
    """Return a request URL's host and path for the log, without the query or its own values.

    Path segments that aren't in PATH_WORDS become "*", so
    "https://api.music.apple.com/v1/catalog/us/search?term=x" is
    "api.music.apple.com/v1/catalog/*/search".
    """
    parts = urlparse(url)
    path = "/".join(
        segment if not segment or segment in PATH_WORDS else "*"
        for segment in parts.path.split("/")
    )
    return parts.netloc + path


def log_refusal(method: str, url: str, response: httpx.Response) -> None:
    """Log a music service's error response: what was asked, its status and its message.

    Never the headers or body sent, which carry tokens. Retry-After is the one response header
    logged: it only says how long to wait, in seconds or as a date.
    """
    retry_after = response.headers.get("Retry-After", "")
    unit = " s" if RETRY_AFTER_SECONDS.fullmatch(retry_after) else ""
    detail = provider_error_detail(response)
    logger.warning(
        "%s %s refused: %d%s%s",
        method,
        endpoint(url),
        response.status_code,
        f", retry after {retry_after}{unit}" if retry_after else "",
        f": {detail}" if detail else "",
    )


class Providers:
    """The Spotify and Apple Music adapters, sharing one HTTP client."""

    def __init__(self, settings: Settings, store: Store) -> None:
        """Open the shared HTTP client; the app closes it when it stops."""
        self.settings = settings
        self.store = store
        self.http = httpx.AsyncClient(timeout=PROVIDER_TIMEOUT_SECONDS, follow_redirects=False)
        self.refresh_lock = asyncio.Lock()
        self.apple_server_token: SignedToken | None = None
        self.verified = VerifiedTracks(VERIFIED_TRACK_LIFETIME)

    def developer_token(self, browser: bool = False) -> str:
        """Return an Apple Music developer token for the browser or for server calls.

        The browser token is limited to the app's origin, lasts APPLE_BROWSER_TOKEN_LIFETIME
        and is signed for every request, so each page that configures MusicKit gets all of it.
        The server token has no origin limit, lasts APPLE_SERVER_TOKEN_LIFETIME, never reaches
        the browser and is reused until APPLE_SERVER_TOKEN_MIN_REMAINING seconds are left.
        """
        cached = self.apple_server_token
        if (
            not browser
            and cached
            and cached["expires"] - APPLE_SERVER_TOKEN_MIN_REMAINING > time.time()
        ):
            return cached["token"]
        # capabilities() already requires the key; checking it here too tells mypy it's set.
        key = self.settings.apple_signing_key
        if key is None or not self.settings.capabilities()["appleMusic"]:
            raise Problem(
                "setup_required",
                "Configure Apple Music developer credentials and server encryption key.",
                503,
            )
        if browser:
            # MusicKit's token is limited to this app. Server calls send no Origin header,
            # so they use an unrestricted token that never reaches the browser.
            signed = self.sign_apple_token(key, APPLE_BROWSER_TOKEN_LIFETIME, self.settings.origin)
            return signed["token"]
        self.apple_server_token = self.sign_apple_token(key, APPLE_SERVER_TOKEN_LIFETIME)
        return self.apple_server_token["token"]

    def sign_apple_token(
        self, key: ec.EllipticCurvePrivateKey, lifetime: int, origin: str | None = None
    ) -> SignedToken:
        """Sign a developer token that lasts lifetime seconds, limited to origin if one is given.

        key is the one the settings loaded at startup, so no request reads the key file.
        """
        now = int(time.time())
        claims: dict[str, Any] = {
            "iss": self.settings.apple_team,
            "iat": now,
            "exp": now + lifetime,
        }
        if origin:
            claims["origin"] = [origin]
        token = jwt.encode(claims, key, algorithm="ES256", headers={"kid": self.settings.apple_key})
        return {"token": token, "expires": now + lifetime}

    async def send(self, method: str, url: str, **kwargs: Any) -> ProviderJSON:
        """Make an HTTP request and return its JSON body, turning failures into Problems."""
        try:
            response = await self.http.request(method, url, **kwargs)
        except httpx.HTTPError as error:
            # The class, such as ReadTimeout or ConnectError, says what went wrong. Its message
            # can repeat the URL.
            logger.warning("%s %s got no response: %s", method, endpoint(url), type(error).__name__)
            raise Problem(
                "upstream_unavailable", "The music service did not return a response.", 502, True
            ) from error
        if response.status_code >= 400:
            log_refusal(method, url, response)
        if response.status_code == 400 and url == "https://accounts.spotify.com/api/token":
            raise Problem(
                "provider_authorization", "Spotify authorization expired. Reconnect Spotify.", 401
            )
        if response.status_code == 429:
            problem = Problem(
                "rate_limited",
                "The music service rate limit was reached. Try again later.",
                429,
                True,
            )
            problem.retry_after = retry_after_seconds(
                response.headers.get("Retry-After", ""), datetime.now(UTC)
            )
            raise problem
        if response.status_code in (401, 403):
            raise Problem(
                "provider_authorization",
                "Reconnect your music service or check account access and subscription.",
                401,
            )
        if response.status_code >= 400:
            raise Problem(
                "provider_rejected"
                if response.status_code < 500 and response.status_code != 408
                else "provider_error",
                "The music service could not complete this request.",
                502,
                response.status_code >= 500,
            )
        try:
            body = response.json() if response.content else {}
        except ValueError as error:
            raise invalid_response() from error
        # Both services answer with an object, and every caller reads it as one.
        if not isinstance(body, dict):
            raise invalid_response()
        return body

    def current_data(self, session: Session) -> SessionData:
        """Reload the session's data from the store, picking up a token another call refreshed."""
        current = self.store.get_by_id(session["id"])
        if not current:
            raise Problem(
                "unauthenticated", "Your session expired. Reconnect your music service.", 401
            )
        session["data"] = current["data"]
        return current["data"]

    async def request(
        self, session: Session, method: str, path: str, **kwargs: Any
    ) -> ProviderJSON:
        """Call the session's music service, first refreshing a Spotify token that's near expiry.

        path is relative to the service's API, or a pagination URL on the same host.
        """
        if session["data"]["service"] == "spotify":
            async with self.refresh_lock:
                # Re-read under the lock so concurrent calls see a token another call refreshed.
                data = self.current_data(session)
                if data.get("expires", 0) <= time.time() + 60:
                    # Spotify can rotate the refresh token, and only its reply carries the new
                    # one. Cancelling the caller, such as a publish, mid-refresh would lose it
                    # and force a reconnect, so the refresh always finishes and is saved first,
                    # still under the lock.
                    await finish_even_if_cancelled(self.refresh_spotify_token(session, data))
            base = "https://api.spotify.com/v1"
            headers = {"Authorization": "Bearer " + data["access_token"]}
        else:
            data = self.current_data(session)
            base = "https://api.music.apple.com"
            headers = {
                "Authorization": "Bearer " + self.developer_token(),
                "Music-User-Token": data["user_token"],
            }
        if path.startswith("https://"):
            if urlparse(path).netloc != urlparse(base).netloc:
                raise Problem("provider_error", "Invalid catalog pagination URL.", 502)
            url = path
        else:
            url = base + path
        return await self.send(method, url, headers=headers, **kwargs)

    async def refresh_spotify_token(self, session: Session, data: SessionData) -> None:
        """Exchange the session's refresh token for a new access token, and save both."""
        try:
            token = await self.send(
                "POST",
                "https://accounts.spotify.com/api/token",
                data={
                    "grant_type": "refresh_token",
                    "refresh_token": data["refresh_token"],
                    "client_id": self.settings.spotify_id,
                },
            )
        except Problem as error:
            error.write_not_started = True
            raise
        if not token.get("access_token") or not isinstance(token.get("expires_in"), (int, float)):
            raise Problem(
                "provider_authorization",
                "Spotify did not return a valid authorization. Reconnect.",
                401,
            )
        data.update(
            {
                "access_token": token["access_token"],
                "expires": time.time() + token["expires_in"],
                "refresh_token": token.get("refresh_token", data["refresh_token"]),
            }
        )
        self.store.save(session)

    async def search(self, session: Session, q: str, offset: int = 0) -> list[ProviderAlbum]:
        """Search the session's catalog and return up to 10 albums, starting at offset."""
        if session["data"]["service"] == "spotify":
            result = await self.request(
                session,
                "GET",
                "/search",
                params={"q": q, "type": "album", "limit": 10, "offset": offset},
            )
            found = parse_reply(SpotifyAlbumSearch, result, "spotify album search").albums
            albums = parse_items(SpotifyAlbum, found.items, "spotify album search")
            return [album.shape() for album in albums]
        result = await self.request(
            session,
            "GET",
            "/v1/catalog/" + session["data"]["storefront"] + "/search",
            params={"term": q, "types": "albums", "limit": 10, "offset": offset},
        )
        results = parse_reply(AppleSearch, result, "apple-music album search").results
        apple_albums = parse_items(AppleAlbum, results.albums.data, "apple-music album search")
        return [album.shape() for album in apple_albums]

    async def search_tracks(
        self,
        session: Session,
        q: str,
        limit: int = 10,
        timeout: float = PROVIDER_TIMEOUT_SECONDS,
    ) -> list[ProviderTrack]:
        """Search the session's catalog and return the songs among the first limit results.

        Songs the service marks as unplayable are left out. Publishing still checks each chosen
        song, so one the service won't play for this user fails preflight before any write.
        """
        if session["data"]["service"] == "spotify":
            # No market: Spotify answers a search with market=from_token with 403 "Insufficient
            # client scope" under this app's playlist-modify-private scope. Results without a
            # market still carry is_playable, but Spotify doesn't document which country it
            # reflects, so unlike album tracks, searched songs aren't recorded as verified and
            # publishing checks them with the user's market.
            result = await self.request(
                session,
                "GET",
                "/search",
                params={"q": q, "type": "track", "limit": limit},
                timeout=timeout,
            )
            found = parse_reply(SpotifyTrackSearch, result, "spotify song search").tracks
            tracks = parse_items(SpotifyTrack, found.items, "spotify song search")
            return [track.shape() for track in tracks if track.playable()]
        result = await self.request(
            session,
            "GET",
            "/v1/catalog/" + session["data"]["storefront"] + "/search",
            params={"term": q, "types": "songs", "limit": limit},
            timeout=timeout,
        )
        results = parse_reply(AppleSearch, result, "apple-music song search").results
        songs = parse_items(AppleSong, results.songs.data, "apple-music song search")
        return [song.shape() for song in songs if song.playable()]

    async def find_track(
        self, session: Session, artist: str, title: str, timeout: float
    ) -> ProviderTrack | None:
        """Return the first catalog song that is this artist's song with this title, if any.

        A search result that is a different song is never returned in its place. A live
        recording of the song is returned only when no result is the song itself, because for
        many covers it's the only recording the catalog has. The search is cut off after timeout
        seconds.
        """
        query = artist + " " + title
        live: ProviderTrack | None = None
        # Spotify's largest page: its results aren't filtered by the user's market, so copies
        # the user can't play may come before the one they can.
        for track in await self.search_tracks(session, query, limit=10, timeout=timeout):
            match = recording_match(artist, title, track["artist"], track["title"])
            if match == "same":
                return track
            if match == "live" and live is None:
                live = track
        return live

    async def album(self, session: Session, album_id: str) -> ProviderAlbum:
        """Return an album with its playable tracks, reading at most ALBUM_PAGE_LIMIT pages."""
        if not re.fullmatch(r"[A-Za-z0-9.\-]+", album_id):
            raise Problem("invalid_id", "Invalid catalog album ID.")
        if session["data"]["service"] == "spotify":
            return await self._spotify_album(session, album_id)
        return await self._apple_album(session, album_id)

    async def _spotify_album(self, session: Session, album_id: str) -> ProviderAlbum:
        """Return a Spotify album with the tracks it says this user can play."""
        # The user's market adds is_playable, matching what preflight checks.
        result = await self.request(
            session, "GET", "/albums/" + album_id, params={"market": "from_token"}
        )
        item = parse_reply(SpotifyAlbumWithTracks, result, "spotify album")
        album = item.shape()
        # Tracks Spotify said are playable in the user's market, as preflight would. A page
        # without is_playable, such as one whose next URL dropped the market, verifies nothing.
        # They're recorded only once every page has been read.
        verified: list[str] = []
        for page in await self._track_pages(session, item.tracks, "spotify album tracks"):
            for track in parse_items(SpotifyTrack, page.items, "spotify album tracks"):
                if track.playable():
                    album["tracks"].append(track.shape())
                    if track.is_playable is True:
                        verified.append(track.id)
        self.verified.remember(session["id"], verified)
        return album

    async def _apple_album(self, session: Session, album_id: str) -> ProviderAlbum:
        """Return an Apple Music album with its playable songs."""
        result = await self.request(
            session,
            "GET",
            "/v1/catalog/" + session["data"]["storefront"] + "/albums/" + album_id,
        )
        if not result.get("data"):
            raise Problem("catalog_miss", "Album unavailable in your storefront.", 404)
        item = parse_reply(AppleAlbumLookup, result, "apple-music album").data[0]
        album = item.shape()
        # Apple Music tracks are never recorded as verified: its preflight checks
        # APPLE_SONG_BATCH tracks per request, so a playlist of a few hundred costs one or two
        # requests anyway.
        tracks = item.relationships.tracks
        for page in await self._track_pages(session, tracks, "apple-music album tracks"):
            songs = parse_items(AppleSong, page.data, "apple-music album tracks")
            album["tracks"].extend(song.shape() for song in songs if song.playable())
        return album

    async def _track_pages(self, session: Session, page: TrackPage, what: str) -> list[TrackPage]:
        """Return an album's track pages: page, the first, then each one a next leads to.

        Stops with provider_error after ALBUM_PAGE_LIMIT pages, or at a page whose reply doesn't
        fit, so a caller sees every page or none.
        """
        pages = [page]
        while page.next:
            if len(pages) == ALBUM_PAGE_LIMIT:
                raise album_pages_exceeded()
            result = await self.request(session, "GET", page.next)
            page = parse_reply(type(page), result, what)
            pages.append(page)
        return pages

    async def validate_spotify_tracks(self, session: Session, ids: list[str]) -> None:
        """Check that every Spotify track is still available, raising the earliest failure."""
        # The workers share one list of tracks, so each finished check starts the next one and a
        # slow track never holds back the ones after it.
        tracks = iter(enumerate(ids))
        failures: list[tuple[int, BaseException]] = []

        async def worker() -> None:
            for index, track_id in tracks:
                # After a failure no new check starts.
                if failures:
                    return
                try:
                    await self.validate_spotify_track(session, track_id)
                except BaseException as error:
                    failures.append((index, error))
                    # Anything other than an Exception, such as cancellation, is still raised.
                    if not isinstance(error, Exception):
                        raise

        # A failure doesn't cancel the running checks; they finish first. Cancelling the publish
        # does, though a check refreshing the Spotify token finishes and saves the refresh first
        # (see request()). With return_exceptions, gather waits until every check has stopped
        # before it raises a worker's error or the publish's cancellation, so none is left running.
        # KeyboardInterrupt and SystemExit are different: they stop the event loop at once.
        results = await asyncio.gather(
            *(worker() for _ in range(VALIDATION_CONCURRENCY)), return_exceptions=True
        )
        for result in results:
            if isinstance(result, BaseException):
                raise result
        if failures:
            # Report the earliest track's failure, regardless of which check finished first.
            _, error = min(failures)
            raise error

    async def validate_spotify_track(self, session: Session, track_id: str) -> None:
        """Raise unavailable_track unless Spotify still offers this track to the user."""
        # Without a market, Spotify omits is_playable and restrictions entirely.
        track = await self.request(
            session, "GET", "/tracks/" + track_id, params={"market": "from_token"}
        )
        playability = parse_reply(SpotifyPlayability, track, "spotify track")
        if not playability.plays(track_id):
            raise unavailable_track()

    async def validate_apple_tracks(self, session: Session, ids: list[str]) -> None:
        """Check Apple Music tracks APPLE_SONG_BATCH at a time with the multi-song lookup.

        Raises unavailable_track for the earliest track the storefront's catalog no longer
        offers as a playable song. The lookup leaves out IDs it doesn't have.
        """
        path = "/v1/catalog/" + session["data"]["storefront"] + "/songs"
        # One batch at a time: a playlist has at most 500 tracks, so this is two requests at most.
        for start in range(0, len(ids), APPLE_SONG_BATCH):
            batch = ids[start : start + APPLE_SONG_BATCH]
            result = await self.request(session, "GET", path, params={"ids": ",".join(batch)})
            # A reply, or a song, that isn't shaped as expected confirms nothing, so its tracks
            # fail the check instead of failing the publish as provider_error.
            data = result.get("data")
            listed = data if isinstance(data, list) else []
            songs = parse_items(ApplePlayability, listed, "apple-music song lookup")
            found = {song.id: song for song in songs}
            for track_id in batch:
                song = found.get(track_id)
                if song is None or not song.playable():
                    raise unavailable_track()

    def fail_preflight(self, op: Operation, *, code: str, message: str) -> Operation:
        """Mark an operation failed before any write, unlocking the draft; save and return it."""
        op.update({"status": "failed", "code": code, "message": message})
        self.store.save_operation(op)
        return op

    async def publish(self, session: Session, op: Operation, payload: PublishPayload) -> Operation:
        """Check the tracks, create the playlist and add them, saving progress after each write.

        Spotify tracks this session's album lookups verified in the last VERIFIED_TRACK_LIFETIME
        seconds aren't checked again.

        A failed track check, or a definite rejection before the playlist exists, marks the
        operation failed so the user can publish again. Any other failure marks it
        needs_attention, and its writes are never replayed.
        """
        # Spotify tracks from this session's recent album lookups were checked then. Checking
        # only the rest keeps a playlist of a few hundred tracks within Spotify's rate limit.
        unchecked = self.verified.unchecked(session["id"], payload["trackIds"])
        service = session["data"]["service"]
        # Preflight is read-only, so any failure here is definitive and unlocks the draft.
        try:
            if service == "spotify":
                await self.validate_spotify_tracks(session, unchecked)
            else:
                await self.validate_apple_tracks(session, unchecked)
        except Problem as error:
            return self.fail_preflight(op, code=error.code, message=error.message)
        except asyncio.CancelledError:
            self.fail_preflight(op, code="cancelled", message=PREFLIGHT_FAILED)
            raise
        except Exception:
            return self.fail_preflight(op, code="provider_error", message=PREFLIGHT_FAILED)
        try:
            if service == "spotify":
                result = await self.request(
                    session,
                    "POST",
                    "/me/playlists",
                    json={"name": payload["name"], "public": False},
                )
                op["playlistId"] = result["id"]
                op["playlistUrl"] = (result.get("external_urls") or {}).get("spotify")
            else:
                result = await self.request(
                    session,
                    "POST",
                    "/v1/me/library/playlists",
                    json={"attributes": {"name": payload["name"]}},
                )
                playlist = result["data"][0]
                op["playlistId"] = playlist["id"]
                op["playlistUrl"] = (playlist.get("attributes") or {}).get("url")
            self.store.save_operation(op)
            # Small bounded batches; writes are never automatically retried.
            for start in range(0, len(payload["trackIds"]), 25):
                batch = payload["trackIds"][start : start + 25]
                if service == "spotify":
                    await self.request(
                        session,
                        "POST",
                        "/playlists/" + op["playlistId"] + "/items",
                        json={"uris": ["spotify:track:" + track_id for track_id in batch]},
                    )
                else:
                    await self.request(
                        session,
                        "POST",
                        "/v1/me/library/playlists/" + op["playlistId"] + "/tracks",
                        json={"data": [{"id": track_id, "type": "songs"} for track_id in batch]},
                    )
                op["addedCount"] += len(batch)
                self.store.save_operation(op)
            op["status"] = "completed"
        except Problem as error:
            if not op.get("playlistId") and (
                error.write_not_started
                or error.code
                in {
                    "provider_authorization",
                    "unauthenticated",
                    "setup_required",
                    "rate_limited",
                    "provider_rejected",
                }
            ):
                op.update({"status": "failed", "code": error.code, "message": error.message})
            else:
                op.update({"status": "needs_attention", "message": UNCERTAIN_PUBLISH})
        except asyncio.CancelledError:
            op.update({"status": "needs_attention", "message": UNCERTAIN_PUBLISH})
            raise
        except Exception:
            # Any other error may have followed a write, so the outcome is unknown.
            op.update({"status": "needs_attention", "message": UNCERTAIN_PUBLISH})
        finally:
            self.store.save_operation(op)
        return op

"""Spotify and Apple Music: tokens, catalog search, track checks and playlist publishing."""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Coroutine, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any, Literal, TypedDict, TypeVar, overload
from urllib.parse import urlparse

import anyio
import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import ec

from .core import (
    AppleMusicCredentials,
    Operation,
    Problem,
    PublishPayload,
    ServiceName,
    Session,
    SessionData,
    Settings,
    SpotifyCredentials,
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

# A JSON object from Spotify or Apple Music. Only the fields the adapters read are relied on.
ProviderJSON = dict[str, Any]
# What reading a response that isn't shaped as the adapters expect raises, such as a missing key.
MALFORMED_CATALOG_ERRORS = (KeyError, IndexError, TypeError, AttributeError)
Result = TypeVar("Result")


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


class SignedToken(TypedDict):
    """A signed Apple Music developer token and when it expires, as a Unix time."""

    token: str
    expires: int


def unavailable_track() -> Problem:
    """Return the error for a selected track the user's account can no longer play."""
    return Problem("unavailable_track", "A selected track is unavailable. Review your selection.")


def not_connected() -> Problem:
    """Return the Problem for a session whose active music service isn't connected."""
    return Problem("unauthenticated", "Connect your music service to continue.", 401)


def session_expired() -> Problem:
    """Return the Problem for a session that expired or was deleted while a request used it."""
    return Problem("unauthenticated", "Your session expired. Reconnect your music service.", 401)


@overload
def credentials(session: Session, service: Literal["spotify"]) -> SpotifyCredentials: ...


@overload
def credentials(session: Session, service: Literal["apple-music"]) -> AppleMusicCredentials: ...


def credentials(
    session: Session, service: ServiceName
) -> SpotifyCredentials | AppleMusicCredentials:
    """Return the credentials of service, which must be the session's active service.

    Raises not_connected() when service isn't active or the session has no credentials for it.
    """
    data = session["data"]
    connection = data.get("connections", {}).get(service)
    if data.get("service") != service or connection is None:
        raise not_connected()
    return connection


def invalid_response() -> Problem:
    """Return the error for a music service response that isn't shaped as expected."""
    return Problem("provider_error", "The music service returned an invalid response.", 502)


@contextmanager
def reading_response(what: str) -> Iterator[None]:
    """Report a reply the block can't read as provider_error, instead of a server error.

    what names the reply in the log, such as "spotify album search". Only the error's class is
    logged, never the reply.
    """
    try:
        yield
    except MALFORMED_CATALOG_ERRORS as error:
        logger.warning("Malformed %s reply (%s)", what, type(error).__name__)
        raise invalid_response() from error


def catalog_text(value: object) -> str:
    """Return value if it's a non-empty string, as catalog IDs and names must be.

    Anything else raises TypeError, so inside reading_response() it becomes provider_error
    where it's read, instead of failing later wherever the value is used.
    """
    if not isinstance(value, str) or not value:
        raise TypeError("expected a non-empty string")
    return value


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


def spotify_track_available(track: ProviderJSON, track_id: str) -> bool:
    """Return whether Spotify will play track_id, or a relinked equivalent, for this user."""
    if track.get("is_playable") is False or track.get("restrictions"):
        return False
    same_track = (
        track.get("id") == track_id or (track.get("linked_from") or {}).get("id") == track_id
    )
    # Spotify may relink to a playable equivalent in the user's market. Development Mode
    # responses no longer include linked_from, so is_playable is the remaining signal.
    return same_track or track.get("is_playable") is True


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
            raise session_expired()
        session["data"] = current["data"]
        return current["data"]

    async def request(
        self, session: Session, method: str, path: str, **kwargs: Any
    ) -> ProviderJSON:
        """Call the session's music service, first refreshing a Spotify token that's near expiry.

        path is relative to the service's API, or a pagination URL on the same host.
        """
        if session["data"].get("service") == "spotify":
            async with self.refresh_lock:
                # Re-read under the lock so concurrent calls see a token another call refreshed.
                self.current_data(session)
                spotify = credentials(session, "spotify")
                if spotify["expires"] <= time.time() + 60:
                    # Spotify can rotate the refresh token, and only its reply carries the new
                    # one. Cancelling the caller, such as a publish, mid-refresh would lose it
                    # and force a reconnect, so the refresh always finishes and is saved first,
                    # still under the lock.
                    spotify = await finish_even_if_cancelled(
                        self.refresh_spotify_token(session, spotify)
                    )
            base = "https://api.spotify.com/v1"
            headers = {"Authorization": "Bearer " + spotify["access_token"]}
        else:
            self.current_data(session)
            base = "https://api.music.apple.com"
            headers = {
                "Authorization": "Bearer " + self.developer_token(),
                "Music-User-Token": credentials(session, "apple-music")["user_token"],
            }
        if path.startswith("https://"):
            if urlparse(path).netloc != urlparse(base).netloc:
                raise Problem("provider_error", "Invalid catalog pagination URL.", 502)
            url = path
        else:
            url = base + path
        return await self.send(method, url, headers=headers, **kwargs)

    async def refresh_spotify_token(
        self, session: Session, spotify: SpotifyCredentials
    ) -> SpotifyCredentials:
        """Exchange the Spotify refresh token for a new access token, and save and return both.

        Only the session's Spotify connection changes, so anything another request saved while
        the refresh was in flight stays. Raises session_expired() if the session ended meanwhile.
        A connect, which replaces the session, waits for the refresh_lock a refresh holds, so it
        carries the new tokens over.
        """
        try:
            token = await self.send(
                "POST",
                "https://accounts.spotify.com/api/token",
                data={
                    "grant_type": "refresh_token",
                    "refresh_token": spotify["refresh_token"],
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
        refreshed: SpotifyCredentials = {
            "access_token": token["access_token"],
            "expires": time.time() + token["expires_in"],
            "refresh_token": token.get("refresh_token", spotify["refresh_token"]),
        }

        def keep_refreshed(data: SessionData) -> None:
            data.setdefault("connections", {})["spotify"] = refreshed

        current = self.store.update_data(session["id"], keep_refreshed)
        if current is None:
            raise session_expired()
        session["data"] = current
        return refreshed

    def album_shape(self, item: ProviderJSON, service: ServiceName) -> ProviderAlbum:
        """Convert a Spotify or Apple Music album into the app's album, with no tracks yet."""
        if service == "spotify":
            return {
                "id": catalog_text(item["id"]),
                "service": service,
                "title": catalog_text(item["name"]),
                "artist": ", ".join(artist["name"] for artist in item.get("artists", [])),
                "artworkUrl": next((image["url"] for image in item.get("images", [])), None),
                "url": item.get("external_urls", {}).get("spotify"),
                "tracks": [],
            }
        attributes = item["attributes"]
        art = attributes.get("artwork", {}).get("url")
        return {
            "id": catalog_text(item["id"]),
            "service": service,
            "title": catalog_text(attributes["name"]),
            "artist": attributes.get("artistName", ""),
            "artworkUrl": art.replace("{w}", "400").replace("{h}", "400") if art else None,
            "url": attributes.get("url"),
            "tracks": [],
        }

    def track_shape(self, track: ProviderJSON, service: ServiceName) -> ProviderTrack:
        """Convert a Spotify or Apple Music track into the app's track."""
        if service == "spotify":
            return {
                "id": catalog_text(track["id"]),
                "title": catalog_text(track["name"]),
                "artist": ", ".join(artist["name"] for artist in track.get("artists", [])),
                "durationMs": track.get("duration_ms"),
                "url": track.get("external_urls", {}).get("spotify"),
            }
        attributes = track["attributes"]
        return {
            "id": catalog_text(track["id"]),
            "title": catalog_text(attributes["name"]),
            "artist": attributes.get("artistName", ""),
            "durationMs": attributes.get("durationInMillis"),
            "url": attributes.get("url"),
        }

    def playable_track(self, track: ProviderJSON, service: ServiceName) -> bool:
        """Return whether preflight would accept this album track."""
        # Offer only what preflight will accept, so a confirmed album can always be published.
        if service == "spotify":
            return spotify_track_available(track, track["id"])
        # Album track lists can include music videos, which are not playlist songs.
        return track.get("type") == "songs" and bool(track.get("attributes", {}).get("playParams"))

    async def search(self, session: Session, q: str, offset: int = 0) -> list[ProviderAlbum]:
        """Search the session's catalog and return up to 10 albums, starting at offset."""
        service = session["data"]["service"]
        if service == "spotify":
            result = await self.request(
                session,
                "GET",
                "/search",
                params={"q": q, "type": "album", "limit": 10, "offset": offset},
            )
            with reading_response("spotify album search"):
                items = result.get("albums", {}).get("items", [])
        else:
            result = await self.request(
                session,
                "GET",
                "/v1/catalog/" + credentials(session, "apple-music")["storefront"] + "/search",
                params={"term": q, "types": "albums", "limit": 10, "offset": offset},
            )
            with reading_response("apple-music album search"):
                items = result.get("results", {}).get("albums", {}).get("data", [])
        with reading_response(service + " album search"):
            return [self.album_shape(item, service) for item in items]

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
        service = session["data"]["service"]
        if service == "spotify":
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
            with reading_response("spotify song search"):
                items = result.get("tracks", {}).get("items", [])
        else:
            result = await self.request(
                session,
                "GET",
                "/v1/catalog/" + credentials(session, "apple-music")["storefront"] + "/search",
                params={"term": q, "types": "songs", "limit": limit},
                timeout=timeout,
            )
            with reading_response("apple-music song search"):
                items = result.get("results", {}).get("songs", {}).get("data", [])
        with reading_response(service + " song search"):
            playable = [item for item in items if self.playable_track(item, service)]
            return [self.track_shape(item, service) for item in playable]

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
        """Return an album with its playable tracks, reading at most 100 pages of tracks."""
        if not re.fullmatch(r"[A-Za-z0-9.\-]+", album_id):
            raise Problem("invalid_id", "Invalid catalog album ID.")
        service = session["data"]["service"]
        if service == "spotify":
            # The user's market adds is_playable, matching what preflight checks.
            item = await self.request(
                session, "GET", "/albums/" + album_id, params={"market": "from_token"}
            )
            with reading_response("spotify album"):
                page = item["tracks"]
        else:
            storefront = credentials(session, "apple-music")["storefront"]
            result = await self.request(
                session, "GET", "/v1/catalog/" + storefront + "/albums/" + album_id
            )
            if not result.get("data"):
                raise Problem("catalog_miss", "Album unavailable in your storefront.", 404)
            with reading_response("apple-music album"):
                item = result["data"][0]
                page = item["relationships"]["tracks"]
        with reading_response(service + " album"):
            album = self.album_shape(item, service)
        # Spotify tracks it said are playable in the user's market, as preflight would. A page
        # without is_playable, such as one whose next URL dropped the market, verifies nothing.
        # Apple Music tracks are never recorded: its preflight checks APPLE_SONG_BATCH tracks per
        # request, so a playlist of a few hundred costs one or two requests anyway.
        verified: list[str] = []
        for _ in range(100):
            with reading_response(service + " album tracks"):
                for track in page.get("items" if service == "spotify" else "data", []):
                    if self.playable_track(track, service):
                        album["tracks"].append(self.track_shape(track, service))
                        if service == "spotify" and track.get("is_playable") is True:
                            verified.append(track["id"])
                next_page = page.get("next")
            if not next_page:
                self.verified.remember(session["id"], verified)
                return album
            if not isinstance(next_page, str):
                raise invalid_response()
            page = await self.request(session, "GET", next_page)
        raise Problem("provider_error", "Album track pagination exceeded the safety limit.", 502)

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
        if not spotify_track_available(track, track_id):
            raise unavailable_track()

    async def validate_apple_tracks(self, session: Session, ids: list[str]) -> None:
        """Check Apple Music tracks APPLE_SONG_BATCH at a time with the multi-song lookup.

        Raises unavailable_track for the earliest track the storefront's catalog no longer
        offers as a playable song. The lookup leaves out IDs it doesn't have.
        """
        path = "/v1/catalog/" + credentials(session, "apple-music")["storefront"] + "/songs"
        # One batch at a time: a playlist has at most 500 tracks, so this is two requests at most.
        for start in range(0, len(ids), APPLE_SONG_BATCH):
            batch = ids[start : start + APPLE_SONG_BATCH]
            result = await self.request(session, "GET", path, params={"ids": ",".join(batch)})
            # A reply that isn't shaped as expected confirms nothing, so its tracks fail the check.
            songs = [song for song in result.get("data") or [] if isinstance(song, dict)]
            found = {song.get("id"): song for song in songs}
            for track_id in batch:
                song = found.get(track_id)
                if (
                    not song
                    or song.get("type") != "songs"
                    or not (song.get("attributes") or {}).get("playParams")
                ):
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

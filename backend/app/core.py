"""Settings, the SQLite store (session data encrypted), rate limits and the API's errors."""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
import time
from collections.abc import Callable, Hashable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, NotRequired, Self, TypedDict, cast

from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from dotenv import load_dotenv

ServiceName = Literal["spotify", "apple-music"]
OperationStatus = Literal["processing", "completed", "failed", "needs_attention"]


class OAuthState(TypedDict):
    """Spotify sign-in state, kept in the session from the login redirect until the callback."""

    state: str
    verifier: str
    expires: float


class SpotifyCredentials(TypedDict):
    """A Spotify connection: its OAuth tokens and when the access token expires (a Unix time)."""

    access_token: str
    refresh_token: str
    expires: float


class AppleMusicCredentials(TypedDict):
    """An Apple Music connection: the Music User Token and the user's storefront, such as "us"."""

    user_token: str
    storefront: str


# Each connected service's credentials, keyed by service name. Functional syntax, because
# "apple-music" isn't a valid identifier.
Connections = TypedDict(
    "Connections",
    {"spotify": SpotifyCredentials, "apple-music": AppleMusicCredentials},
    total=False,
)

# The services a session can connect, in the order the session reports them.
SERVICE_ORDER: tuple[ServiceName, ...] = ("spotify", "apple-music")


class SessionData(TypedDict, total=False):
    """The encrypted part of a session.

    connections holds the credentials of every service the session has connected. service is
    the active one, which catalog lookups and publishing use; the session counts as connected
    only while connections holds it. oauth holds a Spotify sign-in that hasn't reached its
    callback yet. scope is the public recovery scope that connecting a service carries to the
    rotated session; see session_scope().
    """

    service: ServiceName
    connections: Connections
    oauth: OAuthState
    scope: str


class Session(TypedDict):
    """A stored session. Its id is the digest of the cookie value, never the value itself."""

    id: str
    csrf: str
    data: SessionData


class PublishPayload(TypedDict):
    """The playlist a publish creates: main.Playlist with its name trimmed and duplicates dropped.

    The store digests it to spot a publish key reused for a different playlist, so a field
    added to Playlist belongs here too.
    """

    name: str
    trackIds: list[str]


class Operation(TypedDict):
    """A publish operation, as the store keeps it and the API returns it.

    The frontend's PlaylistOperation in types/index.ts mirrors it; change both together.
    """

    id: str
    status: OperationStatus
    addedCount: int
    code: NotRequired[str]
    message: NotRequired[str]
    playlistId: NotRequired[str]
    playlistUrl: NotRequired[str | None]


class Capabilities(TypedDict):
    """Which features are configured; the frontend shows setup states for the rest."""

    spotify: bool
    appleMusic: bool
    recognition: bool


class Problem(Exception):
    """An error the API returns to the browser as JSON, with a stable code."""

    def __init__(self, code: str, message: str, status: int = 400, retryable: bool = False) -> None:
        """Set the code, the user-facing message, the HTTP status and whether a retry can help.

        write_not_started is set when the error came before any provider write, such as a failed
        token refresh. retry_after is set on a rate limit that said how many seconds to wait.
        """
        self.code = code
        self.message = message
        self.status = status
        self.retryable = retryable
        self.write_not_started = False
        self.retry_after: float | None = None


def load_apple_key(path: str) -> ec.EllipticCurvePrivateKey | None:
    """Read and parse the Apple Music signing key at path, or return None if it can't sign.

    ES256 needs a P-256 private key in PEM, as Apple's .p8 download is. A leading ~ means the
    home folder. Why a file can't be used is never returned, so it can't reach a log.
    """
    if not path:
        return None
    try:
        key = serialization.load_pem_private_key(Path(path).expanduser().read_bytes(), None)
    except (OSError, RuntimeError, TypeError, ValueError, UnsupportedAlgorithm):
        # A missing or unreadable file, a ~ with no home folder, a key that needs a password,
        # or a file that isn't a private key in PEM.
        return None
    if isinstance(key, ec.EllipticCurvePrivateKey) and isinstance(key.curve, ec.SECP256R1):
        return key
    return None


@dataclass(frozen=True)
class Settings:
    """Local configuration; env() reads it from the environment and backend/.env.

    Frozen, so apple_signing_key always matches apple_private_path. Use dataclasses.replace()
    for a variant, which loads the key again.
    """

    origin: str = "http://127.0.0.1:3000"
    redirect: str = "http://127.0.0.1:3000/api/auth/spotify/callback"
    spotify_id: str = ""
    encryption_key: str = ""
    apple_team: str = ""
    apple_key: str = ""
    apple_private_path: str = ""
    project: str = ""
    location: str = ""
    model: str = ""
    vertex_verified: bool = False
    store_path: str = ".local/aftertone.sqlite3"
    ttl: int = 86400
    # Read from apple_private_path once, when the settings are built; None if it can't sign.
    apple_signing_key: ec.EllipticCurvePrivateKey | None = field(
        default=None, init=False, repr=False, compare=False
    )

    def __post_init__(self) -> None:
        """Load the Apple Music signing key, so no request reads the key file."""
        # The one field set after construction; a frozen dataclass allows it only this way.
        object.__setattr__(self, "apple_signing_key", load_apple_key(self.apple_private_path))

    @classmethod
    def env(cls) -> Self:
        """Read backend/.env without overriding variables already set, then build settings."""
        load_dotenv(Path(__file__).resolve().parents[1] / ".env")
        return cls(
            origin=os.getenv("FRONTEND_ORIGIN", cls.origin),
            redirect=os.getenv("SPOTIFY_REDIRECT_URI", cls.redirect),
            spotify_id=os.getenv("SPOTIFY_CLIENT_ID", ""),
            encryption_key=os.getenv("TOKEN_ENCRYPTION_KEY", ""),
            apple_team=os.getenv("APPLE_TEAM_ID", ""),
            apple_key=os.getenv("APPLE_KEY_ID", ""),
            apple_private_path=os.getenv("APPLE_PRIVATE_KEY_PATH", ""),
            project=os.getenv("GOOGLE_CLOUD_PROJECT", ""),
            location=os.getenv("GOOGLE_CLOUD_LOCATION", ""),
            model=os.getenv("GEMINI_MODEL", ""),
            vertex_verified=os.getenv("VERTEX_ACCESS_VERIFIED") == "true",
            store_path=os.getenv("STORE_PATH", cls.store_path),
            ttl=int(os.getenv("SESSION_TTL_SECONDS", "86400")),
        )

    def capabilities(self) -> Capabilities:
        """Report which features are configured."""
        key = bool(self.encryption_key)
        return {
            "spotify": key
            and bool(self.spotify_id)
            and self.redirect == self.origin + "/api/auth/spotify/callback",
            # Without a usable signing key every token would fail, so Apple Music isn't offered.
            "appleMusic": key
            and all([self.apple_team, self.apple_key])
            and self.apple_signing_key is not None,
            "recognition": bool(
                self.project and self.location and self.model and self.vertex_verified
            ),
        }


def connected_services(data: SessionData) -> list[ServiceName]:
    """Return the services the session has connected, in SERVICE_ORDER."""
    connections = data.get("connections", {})
    return [service for service in SERVICE_ORDER if service in connections]


def session_scope(session: Session) -> str:
    """Return the session's stable, non-secret scope for the browser's recovery storage.

    It's derived from the session's ID until a connect rotates the session, which stores it in
    the new session's data, so it stays the same until the user disconnects or the session
    expires. Sessions saved before the scope was stored keep the value derived from their ID.
    """
    return session["data"].get("scope") or Store.digest("public-scope:" + session["id"])


def active_service_connected(data: SessionData) -> bool:
    """Return whether the session's active service is one it has connected."""
    return data.get("service") in connected_services(data)


def upgrade_session_data(data: Any) -> SessionData:
    """Return stored session data in today's shape, upgrading the older one-service shape.

    Sessions saved before a session could connect several services kept one service's
    credentials at the top level: access_token, refresh_token and expires for Spotify, or
    user_token and storefront for Apple Music. One whose credentials are incomplete keeps only a
    pending Spotify sign-in, if it had one, so it isn't connected. Data in today's shape, and an
    anonymous session, come back unchanged. The upgrade isn't written back; the session's next
    save stores today's shape.
    """
    service = data.get("service")
    if service is None or "connections" in data:
        # The store wrote it, from a SessionData.
        return cast(SessionData, data)
    upgraded: SessionData = {}
    if "oauth" in data:
        upgraded["oauth"] = data["oauth"]
    if service == "spotify" and all(
        key in data for key in ("access_token", "refresh_token", "expires")
    ):
        upgraded["service"] = "spotify"
        upgraded["connections"] = {
            "spotify": {
                "access_token": data["access_token"],
                "refresh_token": data["refresh_token"],
                "expires": data["expires"],
            }
        }
    elif service == "apple-music" and all(key in data for key in ("user_token", "storefront")):
        upgraded["service"] = "apple-music"
        upgraded["connections"] = {
            "apple-music": {"user_token": data["user_token"], "storefront": data["storefront"]}
        }
    return upgraded


class Store:
    """Sessions and publish operations in local SQLite, with session data encrypted at rest."""

    def __init__(self, settings: Settings) -> None:
        """Open the database, drop expired sessions and flag publishes a restart interrupted.

        An interrupted publish becomes needs_attention, because its writes can't be replayed.
        """
        self.settings = settings
        path = Path(settings.store_path)
        if not path.is_absolute():
            path = Path(__file__).resolve().parents[1] / path
        path.parent.mkdir(parents=True, exist_ok=True)
        # Anonymous local sessions work without setup. Provider authorization never uses this
        # ephemeral key.
        self.cipher = Fernet(
            settings.encryption_key.encode() if settings.encryption_key else Fernet.generate_key()
        )
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS sessions(
            id TEXT PRIMARY KEY, expires REAL, csrf TEXT, data TEXT
        );
        CREATE TABLE IF NOT EXISTS operations(
            id TEXT PRIMARY KEY, owner TEXT, idem TEXT, digest TEXT, expires REAL, data TEXT,
            UNIQUE(owner,idem)
        );
        """)
        self.db.execute("DELETE FROM sessions WHERE expires < ?", (time.time(),))
        self.db.execute("DELETE FROM operations WHERE owner NOT IN (SELECT id FROM sessions)")
        # A process interrupted during a write cannot safely replay it on startup.
        for row in self.db.execute("SELECT id,data FROM operations").fetchall():
            operation: Operation = json.loads(row["data"])
            if operation["status"] == "processing":
                operation["status"] = "needs_attention"
                operation["message"] = (
                    "The local server stopped during publishing. Check your music library "
                    "before creating another playlist."
                )
                self.save_operation(operation)

    @staticmethod
    def digest(raw: str) -> str:
        """Return a string's SHA-256 hex digest.

        It names stored sessions after their cookie, detects a changed publish payload and
        derives the public session scope, so changing it affects all three.
        """
        return hashlib.sha256(raw.encode()).hexdigest()

    def create(self, data: SessionData | None = None) -> tuple[str, Session]:
        """Create a session and return its raw cookie value with the stored session."""
        raw = secrets.token_urlsafe(32)
        session: Session = {
            "id": self.digest(raw),
            "csrf": secrets.token_urlsafe(32),
            "data": data or {},
        }
        self.db.execute(
            "INSERT INTO sessions VALUES (?,?,?,?)",
            (
                session["id"],
                time.time() + self.settings.ttl,
                session["csrf"],
                self.encrypt(session["data"]),
            ),
        )
        return raw, session

    def encrypt(self, data: SessionData) -> str:
        """Serialize session data as JSON and encrypt it with the store's key."""
        return self.cipher.encrypt(json.dumps(data).encode()).decode()

    def get(self, raw: str | None) -> Session | None:
        """Return the live session for a raw cookie value, or None."""
        if not raw:
            return None
        return self.get_by_id(self.digest(raw))

    def get_by_id(self, sid: str) -> Session | None:
        """Return the live session with this ID, or None if it expired or can't be decrypted."""
        row = self.db.execute(
            "SELECT * FROM sessions WHERE id=? AND expires>?", (sid, time.time())
        ).fetchone()
        if not row:
            return None
        try:
            return {
                "id": row["id"],
                "csrf": row["csrf"],
                "data": upgrade_session_data(json.loads(self.cipher.decrypt(row["data"].encode()))),
            }
        except Exception:
            return None

    def save(self, session: Session) -> None:
        """Encrypt and store the session's data; its expiry doesn't change."""
        self.db.execute(
            "UPDATE sessions SET data=? WHERE id=?", (self.encrypt(session["data"]), session["id"])
        )

    def update_data(self, sid: str, change: Callable[[SessionData], None]) -> SessionData | None:
        """Apply change to a live session's stored data and save it, all in one step.

        Nothing can run between the read and the write, so a writer that changes only its own
        fields never undoes another request's change. Returns the changed data, or None if the
        session expired or was deleted.
        """
        session = self.get_by_id(sid)
        if session is None:
            return None
        change(session["data"])
        self.save(session)
        return session["data"]

    def rotate(self, sid: str, data: SessionData) -> tuple[str, Session]:
        """Replace a session with a new one holding data, and return the new cookie value.

        Connecting a service rotates the session. Its publish operations move to the new session,
        expiring no sooner than it does, so a publish that needs attention, and its idempotency
        key, survive; only the old session itself is deleted.
        """
        self.db.execute("BEGIN IMMEDIATE")
        try:
            raw, session = self.create(data)
            self.db.execute(
                "UPDATE operations SET owner=?, expires=MAX(expires, ?) WHERE owner=?",
                (session["id"], time.time() + self.settings.ttl, sid),
            )
            self.db.execute("DELETE FROM sessions WHERE id=?", (sid,))
            self.db.execute("COMMIT")
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise
        return raw, session

    def delete(self, sid: str) -> None:
        """Delete a session and its publish operations."""
        self.db.execute("DELETE FROM sessions WHERE id=?", (sid,))
        self.db.execute("DELETE FROM operations WHERE owner=?", (sid,))

    def begin_operation(
        self, owner: str, idem: str, payload: PublishPayload
    ) -> tuple[Operation, bool]:
        """Start a publish under an idempotency key, or return the one the key already started.

        Returns the operation and whether it was created. Reusing a key for a different payload
        raises idempotency_conflict, and reusing an expired one raises operation_expired.
        """
        digest = self.digest(json.dumps(payload, sort_keys=True, separators=(",", ":")))
        op: Operation = {"id": secrets.token_urlsafe(18), "status": "processing", "addedCount": 0}
        self.db.execute("BEGIN IMMEDIATE")
        try:
            existing = self.db.execute(
                "SELECT * FROM operations WHERE owner=? AND idem=?", (owner, idem)
            ).fetchone()
            if existing:
                if existing["expires"] <= time.time():
                    raise Problem(
                        "operation_expired",
                        "This publish record expired. Check your music library before publishing "
                        "again.",
                        410,
                    )
                if existing["digest"] != digest:
                    raise Problem(
                        "idempotency_conflict",
                        "This publish key was already used for a different playlist.",
                        409,
                    )
                self.db.execute("COMMIT")
                return json.loads(existing["data"]), False
            # Expire no sooner than the owner session, so a live session can always re-check its
            # publish. Records are still deleted with their session.
            self.db.execute(
                "INSERT INTO operations VALUES (?,?,?,?,?,?)",
                (op["id"], owner, idem, digest, time.time() + self.settings.ttl, json.dumps(op)),
            )
            self.db.execute("COMMIT")
            return op, True
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise

    def get_operation(self, op_id: str, owner: str) -> Operation | None:
        """Return the owner's unexpired publish operation, or None."""
        row = self.db.execute(
            "SELECT data FROM operations WHERE id=? AND owner=? AND expires>?",
            (op_id, owner, time.time()),
        ).fetchone()
        return json.loads(row["data"]) if row else None

    def save_operation(self, op: Operation) -> None:
        """Overwrite the stored state of a publish operation."""
        self.db.execute("UPDATE operations SET data=? WHERE id=?", (json.dumps(op), op["id"]))


class RateLimiter:
    """In-memory sliding-window request counts per key."""

    def __init__(self, window: float = 60) -> None:
        """Count requests over a window of this many seconds."""
        self.window = window
        self.hits: dict[Hashable, list[float]] = {}
        self.pruned_at = float("-inf")

    def hit(self, key: Hashable, maximum: int, now: float | None = None) -> None:
        """Record a request, raising rate_limited if the key already has maximum in the window."""
        now = time.monotonic() if now is None else now
        # Once per window, drop keys whose newest hit left it, so abandoned sessions don't
        # accumulate and the map isn't rebuilt on every request.
        if now - self.pruned_at >= self.window:
            self.hits = {
                k: times for k, times in self.hits.items() if now - times[-1] < self.window
            }
            self.pruned_at = now
        recent = [t for t in self.hits.get(key, []) if now - t < self.window]
        if len(recent) >= maximum:
            raise Problem(
                "rate_limited", "Too many requests. Wait a minute and try again.", 429, True
            )
        self.hits[key] = recent + [now]


class VerifiedTracks:
    """Track IDs each session recently got from the server's own playable-track lookups.

    Publishing doesn't check these again, so a playlist built from confirmed albums doesn't spend
    Spotify's rate limit re-checking every track. Kept in memory, so after a restart every track
    is checked again, and one session's record never counts for another.
    """

    def __init__(self, lifetime: float) -> None:
        """Remember each track for this many seconds after its lookup."""
        self.lifetime = lifetime
        # Session ID -> track ID -> when that entry expires, on the time.monotonic clock.
        self.expiries: dict[str, dict[str, float]] = {}
        self.pruned_at = float("-inf")

    def remember(self, session_id: str, track_ids: Iterable[str], now: float | None = None) -> None:
        """Record that the server just found these tracks playable for this session.

        Once per lifetime it also drops expired entries, and sessions left with none, so the
        tracks of abandoned sessions don't accumulate and the record isn't rebuilt on every lookup.
        """
        now = time.monotonic() if now is None else now
        if now - self.pruned_at >= self.lifetime:
            unexpired: dict[str, dict[str, float]] = {}
            for session, entries in self.expiries.items():
                kept = {track: expires for track, expires in entries.items() if expires > now}
                if kept:
                    unexpired[session] = kept
            self.expiries = unexpired
            self.pruned_at = now
        looked_up = dict.fromkeys(track_ids, now + self.lifetime)
        if looked_up:
            self.expiries.setdefault(session_id, {}).update(looked_up)

    def unchecked(
        self, session_id: str, track_ids: list[str], now: float | None = None
    ) -> list[str]:
        """Return, in their order, the track IDs this session has no unexpired entry for."""
        now = time.monotonic() if now is None else now
        entries = self.expiries.get(session_id, {})
        # A track with no entry counts as expired.
        return [track for track in track_ids if entries.get(track, now) <= now]

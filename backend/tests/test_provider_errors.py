import logging
from datetime import UTC, datetime

import httpx
import pytest

from app.catalog import AppleAlbumLookup, AppleStorefronts
from app.core import Problem
from app.providers import (
    ERROR_DETAIL_LIMIT,
    endpoint,
    log_refusal,
    parse_reply,
    provider_error_detail,
    retry_after_seconds,
)

NOW = datetime(2026, 10, 21, 7, 27, 30, tzinfo=UTC)


@pytest.mark.parametrize(
    ("value", "seconds"),
    [
        ("30", 30),
        ("0", 0),
        ("15005", 15005),
        # An HTTP date, 30 seconds after NOW.
        ("Wed, 21 Oct 2026 07:28:00 GMT", 30),
        # The same moment written with "-0000", which RFC 5322 uses for UTC too.
        ("Wed, 21 Oct 2026 07:28:00 -0000", 30),
        # A date already past means there's nothing left to wait.
        ("Wed, 21 Oct 2026 07:00:00 GMT", 0),
        ("", None),
        ("soon", None),
        ("-5", None),
        ("Wed, 99 Foo 2026 99:99:99 GMT", None),
        # Not ASCII digits, though str.isdigit() accepts it.
        ("²", None),
        # Too many digits to be a real wait; float() would make it inf.
        ("9" * 400, None),
    ],
)
def test_retry_after_says_how_many_seconds_to_wait(value, seconds):
    assert retry_after_seconds(value, NOW) == seconds


@pytest.mark.parametrize(
    ("body", "detail"),
    [
        # Spotify's Web API.
        (
            {"error": {"status": 403, "message": "Insufficient client scope"}},
            "Insufficient client scope",
        ),
        # Spotify's accounts service, which refreshes tokens, with and without a description.
        (
            {"error": "invalid_grant", "error_description": "Refresh token revoked"},
            "invalid_grant: Refresh token revoked",
        ),
        ({"error": "invalid_client"}, "invalid_client"),
        # Apple Music lists errors; the first one is enough, with or without a detail.
        (
            {
                "errors": [
                    {"status": "401", "title": "Unauthorized", "detail": "Authentication failed"},
                    {"status": "500", "title": "Another error"},
                ]
            },
            "Unauthorized: Authentication failed",
        ),
        ({"errors": [{"status": "403", "title": "Forbidden"}]}, "Forbidden"),
    ],
)
def test_the_provider_s_own_message_is_read(body, detail):
    assert provider_error_detail(httpx.Response(400, json=body)) == detail


@pytest.mark.parametrize(
    "response",
    [
        # Not JSON, or no body at all.
        httpx.Response(502, content=b"<html>Bad gateway</html>"),
        httpx.Response(429),
        # JSON, but not a shape with a message in it.
        httpx.Response(400, json=["unexpected"]),
        httpx.Response(400, json={"error": {"status": 400}}),
        httpx.Response(400, json={"error": 42}),
        httpx.Response(400, json={"errors": []}),
        httpx.Response(400, json={"errors": "unexpected"}),
        httpx.Response(400, json={"errors": [{"status": "400"}]}),
    ],
)
def test_a_body_without_a_message_gives_nothing(response):
    assert provider_error_detail(response) == ""


def test_a_long_message_is_cut_short():
    response = httpx.Response(400, json={"error": {"status": 400, "message": "x" * 1000}})
    assert provider_error_detail(response) == "x" * ERROR_DETAIL_LIMIT


def test_a_message_can_t_start_a_new_log_line():
    message = "Bad request\r\nGET api.spotify.com/v1/me refused: 401\t"
    response = httpx.Response(400, json={"error": {"status": 400, "message": message}})
    assert provider_error_detail(response) == "Bad request GET api.spotify.com/v1/me refused: 401"


SEARCH = "https://api.spotify.com/v1/search?q=x"


@pytest.mark.parametrize(
    ("response", "logged"),
    [
        (httpx.Response(429), "GET api.spotify.com/v1/search refused: 429"),
        (
            httpx.Response(429, headers={"Retry-After": "30"}),
            "GET api.spotify.com/v1/search refused: 429, retry after 30 s",
        ),
        # Retry-After can also be a date, which takes no unit.
        (
            httpx.Response(503, headers={"Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT"}),
            "GET api.spotify.com/v1/search refused: 503, retry after Wed, 21 Oct 2026 07:28:00 GMT",
        ),
        (
            httpx.Response(404, json={"error": {"status": 404, "message": "Not found"}}),
            "GET api.spotify.com/v1/search refused: 404: Not found",
        ),
    ],
)
def test_a_refusal_is_logged_with_its_status_and_what_the_service_said(caplog, response, logged):
    with caplog.at_level(logging.WARNING, logger="app.providers"):
        log_refusal("GET", SEARCH, response)
    assert [record.getMessage() for record in caplog.records] == [logged]


@pytest.mark.parametrize(
    ("url", "logged"),
    [
        ("https://api.spotify.com/v1/search?q=Toto+Africa&type=track", "api.spotify.com/v1/search"),
        (
            "https://api.spotify.com/v1/tracks/abc123?market=from_token",
            "api.spotify.com/v1/tracks/*",
        ),
        (
            "https://api.spotify.com/v1/albums/abc123/tracks?offset=50",
            "api.spotify.com/v1/albums/*/tracks",
        ),
        ("https://api.spotify.com/v1/playlists/p1/items", "api.spotify.com/v1/playlists/*/items"),
        ("https://accounts.spotify.com/api/token", "accounts.spotify.com/api/token"),
        # Apple's storefront comes before the resource, which still tells its calls apart.
        (
            "https://api.music.apple.com/v1/catalog/us/search?term=x",
            "api.music.apple.com/v1/catalog/*/search",
        ),
        (
            "https://api.music.apple.com/v1/catalog/gb/songs?ids=1,2",
            "api.music.apple.com/v1/catalog/*/songs",
        ),
        (
            "https://api.music.apple.com/v1/me/library/playlists/p.abc/tracks",
            "api.music.apple.com/v1/me/library/playlists/*/tracks",
        ),
    ],
)
def test_the_log_names_the_api_without_its_query_or_ids(url, logged):
    assert endpoint(url) == logged


@pytest.mark.parametrize("model", [AppleAlbumLookup, AppleStorefronts])
def test_a_reply_without_the_first_item_it_needs_is_a_provider_error(model, caplog):
    with pytest.raises(Problem) as raised:
        parse_reply(model, {"data": []}, "apple-music")
    assert raised.value.code == "provider_error"
    assert "Malformed apple-music reply at data (too_short)" in caplog.text

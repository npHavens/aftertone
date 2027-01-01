import httpx
import pytest

from app.providers import ERROR_DETAIL_LIMIT, endpoint, provider_error_detail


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


@pytest.mark.parametrize(
    ("url", "logged"),
    [
        ("https://api.spotify.com/v1/search?q=Toto+Africa&type=track", "api.spotify.com/v1/search"),
        ("https://api.spotify.com/v1/tracks/abc123?market=from_token", "api.spotify.com/v1/tracks"),
        ("https://accounts.spotify.com/api/token", "accounts.spotify.com/api/token"),
        (
            "https://api.music.apple.com/v1/catalog/us/search?term=x",
            "api.music.apple.com/v1/catalog",
        ),
    ],
)
def test_the_log_names_the_api_without_its_query_or_ids(url, logged):
    assert endpoint(url) == logged

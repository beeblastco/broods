"""A fake Broods API on httpx.MockTransport, shared by the unit tests."""

import json
from collections.abc import Callable

import httpx
import pytest

from broods import AsyncBroods, Broods

BASE_URL = "https://api.test"
KEY = "bask_test"

Reply = httpx.Response | Callable[[httpx.Request], httpx.Response]


# Each test registers replies per `METHOD /path`; a list of replies is served in order.
class FakeApi:
    """Records every request and answers from the replies a test registered."""

    def __init__(self) -> None:
        """Start with no replies; an unregistered route answers 599."""
        self.requests: list[httpx.Request] = []
        self._replies: dict[str, list[Reply]] = {}

    def on(self, route: str, *replies: Reply) -> None:
        """Answer `route` (such as `GET /v1/agents`) with `replies`, the last one repeating."""
        self._replies[route] = list(replies)

    def handle(self, request: httpx.Request) -> httpx.Response:
        """The MockTransport handler."""
        self.requests.append(request)
        path = request.url.raw_path.decode().split("?")[0]
        replies = self._replies.get(f"{request.method} {path}")
        if not replies:
            return httpx.Response(status_code=599, text=f"no reply for {request.method} {request.url}")
        reply = replies.pop(0) if len(replies) > 1 else replies[0]

        return reply(request) if callable(reply) else reply

    @property
    def last(self) -> httpx.Request:
        """The most recent request."""
        return self.requests[-1]


def body_of(request: httpx.Request) -> dict[str, object]:
    """The request's JSON object body."""
    return json.loads(request.content)


def ok(payload: object, status: int = 200) -> httpx.Response:
    """A JSON response."""
    return httpx.Response(status_code=status, json=payload)


@pytest.fixture
def api() -> FakeApi:
    """A fresh fake API."""
    return FakeApi()


@pytest.fixture
def client(api: FakeApi) -> Broods:
    """A sync client on the fake API, retrying at most twice."""
    return Broods(api_key=KEY, base_url=BASE_URL, http_client=httpx.Client(transport=httpx.MockTransport(api.handle)))


@pytest.fixture
def async_client(api: FakeApi) -> AsyncBroods:
    """An async client on the fake API."""
    transport = httpx.MockTransport(api.handle)

    return AsyncBroods(api_key=KEY, base_url=BASE_URL, http_client=httpx.AsyncClient(transport=transport))

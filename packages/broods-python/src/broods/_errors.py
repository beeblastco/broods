"""Errors the Broods clients raise."""

import json
import re

import httpx
from typing_extensions import TypedDict

_SSE_DATA = re.compile(r"^data: (.*)$", re.MULTILINE)


class _ErrorFields(TypedDict, total=False):
    message: str
    type: str
    code: str


# A JSON envelope, or a streamed refusal frame whose `type` names the frame, not the error.
class _WireError(TypedDict, total=False):
    error: str | _ErrorFields
    code: str
    errorType: str


# Raised for every refusal a Broods server sends; callers branch on `code`.
class BroodsApiError(Exception):
    """A refusal from a Broods server. Branch on `code`, which stays stable across releases."""

    status: int
    code: str | None
    type: str | None
    message: str
    body: str

    def __init__(self, *, prefix: str, status: int, body: str) -> None:
        """Parse the server's error envelope out of `body`, or keep the raw body as the message."""
        message, code, error_type = _error_envelope(body=body)
        self.status = status
        self.code = code
        self.type = error_type
        self.message = message if message is not None else body
        self.body = body
        suffix = f" ({code})" if code else ""
        super().__init__(f"{prefix} {self.message}{suffix}")

    @classmethod
    def from_response(cls, response: httpx.Response) -> "BroodsApiError":
        """Build the error for a response that was already read."""
        request = response.request
        path = request.url.raw_path.decode()

        return cls(
            prefix=f"{request.method} {path} failed with {response.status_code}:",
            status=response.status_code,
            body=response.text,
        )


# Raised when no answer arrived in time, or a run did not settle before `wait_for_async_status` gave up.
class BroodsTimeoutError(TimeoutError):
    """The server sent no answer in time."""


def _error_envelope(*, body: str) -> tuple[str | None, str | None, str | None]:
    match = _SSE_DATA.search(body)
    try:
        wire: _WireError = json.loads(match.group(1) if match else body)
        error = wire.get("error")
        if isinstance(error, str):
            return error, wire.get("code"), wire.get("errorType")
        if error is None:
            return None, None, None

        return error.get("message"), error.get("code"), error.get("type")
    except (AttributeError, ValueError):
        return None, None, None

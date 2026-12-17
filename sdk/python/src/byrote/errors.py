from __future__ import annotations

from typing import Any, Optional


class ByroteError(Exception):
    """An error answer from a byrote server: an RFC 9457 problem with a stable `code`."""

    def __init__(self, status: int, code: str, detail: str, body: Optional[Any] = None) -> None:
        super().__init__(f"{status} {code}: {detail}")
        self.status = status
        self.code = code
        self.detail = detail
        self.body = body


class ToolError(Exception):
    """Raise from a tool to answer `{"error": ...}`. The protocol reads that as: the call had no effect.

    A write that partly happened must not raise this. Let it return what it did, or let the exception
    escape so the outcome stays unknown and a person is asked.
    """

    code: Optional[str] = None

    def __init__(self, message: str, code: Optional[str] = None, retry_after_s: Optional[float] = None) -> None:
        super().__init__(message)
        self.message = message
        if code is not None:
            self.code = code
        self.retry_after_s = retry_after_s


class AuthRequired(ToolError):
    """The user's connection to this tool is gone. The run fails with TOOL_AUTH; resume it once they reconnect."""

    code = "auth"


class RateLimited(ToolError):
    """byrote waits `retry_after_s` and calls again, even for a write."""

    code = "rate_limited"

    def __init__(self, message: str = "rate limited", retry_after_s: float = 1) -> None:
        super().__init__(message, "rate_limited", retry_after_s)

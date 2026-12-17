"""Byrote-Signature: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`, as in protocol/v1."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import Iterable, Optional, Union

TOLERANCE_SECONDS = 300


class SignatureError(Exception):
    """The request was not signed by byrote with one of your secrets, or not recently."""


def sign(secret: str, body: Union[bytes, str], now: Optional[float] = None) -> str:
    raw = body.encode() if isinstance(body, str) else body
    t = int(now if now is not None else time.time())
    digest = hmac.new(secret.encode(), f"{t}.".encode() + raw, hashlib.sha256).hexdigest()
    return f"t={t},v1={digest}"


def sign_hook(
    secret: str,
    tenant: str,
    workflow: str,
    body: Union[bytes, str],
    delivery: Optional[str] = None,
    now: Optional[float] = None,
) -> str:
    """The Byrote-Signature for one delivery to `POST /v1/hooks/{tenant}/{workflow}`.

    The tenant, the workflow and the delivery id are signed with the body, so the signature is good for that hook only.
    Send the same `delivery` as the Byrote-Delivery header; a retry with the same id starts no second run.
    """
    raw = body.encode() if isinstance(body, str) else body
    scope = json.dumps([tenant, workflow, delivery or ""], separators=(",", ":"), ensure_ascii=False)
    return sign(secret, scope.encode() + b"." + raw, now)


def verify_signature(
    body: Union[bytes, str],
    header: Optional[str],
    secrets: Union[str, Iterable[str]],
    tolerance: int = TOLERANCE_SECONDS,
    now: Optional[float] = None,
) -> None:
    """Raises SignatureError unless `header` signs `body` with one of `secrets`, within `tolerance` seconds.

    Pass several secrets while you rotate: byrote signs with its first, and any of yours is accepted.
    Check the raw body, before any JSON parsing: a re-serialised body does not match.
    """
    raw = body.encode() if isinstance(body, str) else body
    keys = [secrets] if isinstance(secrets, str) else [s for s in secrets if s]
    if not keys:
        raise SignatureError("no secret configured")
    fields = dict(part.split("=", 1) for part in (header or "").split(",") if "=" in part)
    try:
        t = int(fields.get("t", ""))
        given = bytes.fromhex(fields.get("v1", ""))
    except ValueError:
        raise SignatureError("missing or malformed signature") from None
    if len(given) != 32:
        raise SignatureError("missing or malformed signature")
    signed = f"{t}.".encode() + raw
    if not any(hmac.compare_digest(given, hmac.new(k.encode(), signed, hashlib.sha256).digest()) for k in keys):
        raise SignatureError("signature does not match")
    if abs((now if now is not None else time.time()) - t) > tolerance:
        raise SignatureError("timestamp outside the five-minute window")

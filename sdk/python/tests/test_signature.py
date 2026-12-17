import time

import pytest

from byrote import SignatureError, sign, verify_signature

BODY = b'{"type":"tools.list","id":"cb_1","tenant":"acme"}'


def test_a_signature_from_the_secret_passes():
    verify_signature(BODY, sign("s" * 20, BODY), "s" * 20)


def test_any_secret_in_rotation_passes():
    verify_signature(BODY, sign("new-secret-0123456", BODY), ["old-secret-0123456", "new-secret-0123456"])


@pytest.mark.parametrize(
    "header, reason",
    [
        (None, "malformed"),
        ("", "malformed"),
        ("t=1,v1=zz", "malformed"),
        (sign("other-secret-012345", BODY), "does not match"),
        (sign("s" * 20, BODY, now=time.time() - 400), "five-minute"),
        (sign("s" * 20, BODY, now=time.time() + 400), "five-minute"),
    ],
)
def test_refused(header, reason):
    with pytest.raises(SignatureError, match=reason):
        verify_signature(BODY, header, "s" * 20)


def test_a_changed_body_is_refused():
    with pytest.raises(SignatureError, match="does not match"):
        verify_signature(BODY.replace(b"acme", b"evil"), sign("s" * 20, BODY), "s" * 20)


def test_no_secret_refuses_everything():
    with pytest.raises(SignatureError, match="no secret"):
        verify_signature(BODY, sign("", BODY), [])


def test_matches_the_typescript_signer_byte_for_byte():
    # The same input as byrote's sign() in src/triggers/webhook.ts, at a fixed time.
    assert sign("secret", "{}", now=1_700_000_000) == "t=1700000000,v1=" + __import__("hmac").new(b"secret", b"1700000000.{}", "sha256").hexdigest()

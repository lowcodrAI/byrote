import json

from byrote import AuthRequired, CallContext, Platform, RateLimited, ToolError, sign

SECRET = "a-secret-of-some-length"


def make() -> Platform:
    platform = Platform(secrets=[SECRET])

    @platform.tool("crm.contacts", effect="read", input_schema={"type": "object"})
    def contacts(args, ctx: CallContext):
        """The contacts."""
        if ctx.actor == "gone":
            raise AuthRequired("reconnect")
        if ctx.actor == "busy":
            raise RateLimited(retry_after_s=2)
        return {"tenant": ctx.tenant, "key": ctx.idempotency_key, "delivery": ctx.delivery}

    @platform.tool("mail.send")
    def send(args, ctx):
        raise ToolError("no such address")

    return platform


def call(platform: Platform, envelope: dict, secret: str = SECRET, delivery: str = "d_1"):
    body = json.dumps(envelope).encode()
    return platform.handle(body, {"Byrote-Signature": sign(secret, body), "Byrote-Delivery": delivery})


def test_lists_tools_in_order_with_their_effects():
    status, body = call(make(), {"type": "tools.list", "id": "1", "tenant": "acme"})
    assert status == 200
    assert [(t["name"], t["effect"], t["description"]) for t in body["tools"]] == [("crm.contacts", "read", "The contacts."), ("mail.send", "write", "")]


def test_a_call_gets_the_tenant_key_and_delivery():
    status, body = call(make(), {"type": "tool.call", "id": "1", "tenant": "acme", "tool": "crm.contacts", "args": {}, "effect": "read", "idempotency_key": "k1"}, delivery="tc_9")
    assert (status, body) == (200, {"output": {"tenant": "acme", "key": "k1", "delivery": "tc_9"}})


def test_errors_mean_no_effect_and_carry_their_codes():
    platform = make()
    base = {"type": "tool.call", "id": "1", "tenant": "acme", "tool": "crm.contacts", "args": {}, "effect": "read"}
    assert call(platform, {**base, "actor": "gone"})[1] == {"error": {"message": "reconnect", "code": "auth"}}
    assert call(platform, {**base, "actor": "busy"})[1] == {"error": {"message": "rate limited", "code": "rate_limited", "retry_after_s": 2}}
    assert call(platform, {**base, "tool": "mail.send"})[1] == {"error": {"message": "no such address"}}
    assert call(platform, {**base, "tool": "shell.exec"})[1]["error"]["code"] == "not_found"


def test_a_bad_signature_is_a_401_and_runs_nothing():
    status, body = call(make(), {"type": "tools.list", "id": "1", "tenant": "acme"}, secret="wrong-secret-0123")
    assert status == 401 and "does not match" in body["error"]["message"]


def test_catalog_limits_what_a_tenant_sees_and_calls():
    platform = make()
    platform.catalog = lambda ctx: ["mail.send"] if ctx.tenant == "small" else list(platform.tools)
    assert [t["name"] for t in call(platform, {"type": "tools.list", "id": "1", "tenant": "small"})[1]["tools"]] == ["mail.send"]
    reply = call(platform, {"type": "tool.call", "id": "1", "tenant": "small", "tool": "crm.contacts", "args": {}, "effect": "read"})[1]
    assert reply["error"]["code"] == "not_found"


def test_events_and_unknown_types():
    platform = make()
    seen = []
    platform.on_event = lambda event, ctx: seen.append((event["event"], ctx.delivery))
    assert call(platform, {"type": "event", "id": "e1", "tenant": "acme", "event": "run.completed"}, delivery="e1")[0] == 200
    assert seen == [("run.completed", "e1")]
    assert call(platform, {"type": "future.thing", "id": "1", "tenant": "acme"})[0] == 400
    assert call(platform, {"type": "llm.complete", "id": "1", "tenant": "acme"})[0] == 404


def test_header_names_are_case_insensitive():
    body = json.dumps({"type": "tools.list", "id": "1", "tenant": "acme"}).encode()
    assert make().handle(body, {"BYROTE-SIGNATURE": sign(SECRET, body)})[0] == 200

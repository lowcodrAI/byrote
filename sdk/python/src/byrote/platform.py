"""The platform side of the protocol: one handler for byrote's callbacks, in any web framework."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Tuple, Union

from .errors import ToolError
from .signature import SignatureError, verify_signature


@dataclass
class CallContext:
    """Who a callback is for. `delivery` is the same on every retry of one delivery: use it to drop repeats."""

    tenant: str
    actor: Optional[str]
    delivery: str
    run_id: Optional[str] = None
    step: Optional[int] = None
    idempotency_key: Optional[str] = None


@dataclass
class Tool:
    name: str
    fn: Callable[[Dict[str, Any], CallContext], Any]
    input_schema: Dict[str, Any]
    effect: str = "write"
    description: str = ""
    output_schema: Optional[Dict[str, Any]] = None
    idempotent: bool = False

    def describe(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"name": self.name, "description": self.description, "input_schema": self.input_schema, "effect": self.effect}
        if self.output_schema:
            out["output_schema"] = self.output_schema
        if self.idempotent:
            out["idempotent"] = True
        return out


Response = Tuple[int, Dict[str, Any]]


@dataclass
class Platform:
    """Register tools, then answer every byrote callback with `handle(body, headers)`.

    `secrets` may hold several values while you rotate one. Each tool runs with the credentials of the
    tenant, or of the user named by `ctx.actor`: byrote never holds them.
    """

    secrets: Union[str, List[str]]
    tools: Dict[str, Tool] = field(default_factory=dict)
    on_event: Optional[Callable[[Dict[str, Any], CallContext], None]] = None
    on_llm: Optional[Callable[[Dict[str, Any], CallContext], Dict[str, Any]]] = None
    catalog: Optional[Callable[[CallContext], Iterable[str]]] = None
    """Which tool names a tenant or user has connected. All registered tools when not set."""

    def tool(
        self,
        name: str,
        input_schema: Optional[Dict[str, Any]] = None,
        effect: str = "write",
        description: str = "",
        output_schema: Optional[Dict[str, Any]] = None,
        idempotent: bool = False,
    ) -> Callable[[Callable[[Dict[str, Any], CallContext], Any]], Callable[[Dict[str, Any], CallContext], Any]]:
        """Decorator: `@platform.tool("crm.contacts", effect="read")`. Names are `namespace.tool`."""
        if "." not in name.strip(".") or effect not in ("read", "write"):
            raise ValueError("a tool is named namespace.tool, and its effect is read or write")

        def register(fn: Callable[[Dict[str, Any], CallContext], Any]) -> Callable[[Dict[str, Any], CallContext], Any]:
            self.tools[name] = Tool(name, fn, input_schema or {"type": "object"}, effect, description or (fn.__doc__ or "").strip(), output_schema, idempotent)
            return fn

        return register

    def handle(self, body: Union[bytes, str], headers: Mapping[str, str]) -> Response:
        """Pass the raw request body and its headers. Returns (status, JSON body) to send back."""
        lower = {k.lower(): v for k, v in headers.items()}
        try:
            verify_signature(body, lower.get("byrote-signature"), self.secrets)
        except SignatureError as error:
            return 401, {"error": {"message": str(error)}}
        try:
            envelope = json.loads(body)
        except ValueError:
            return 400, {"error": {"message": "the body is not JSON"}}
        ctx = CallContext(
            tenant=str(envelope.get("tenant", "")), actor=envelope.get("actor"), delivery=lower.get("byrote-delivery") or str(envelope.get("id", "")),
            run_id=envelope.get("run_id"), step=envelope.get("step"), idempotency_key=envelope.get("idempotency_key"),
        )
        kind = envelope.get("type")
        if kind == "tools.list":
            allowed = set(self.catalog(ctx)) if self.catalog else None
            return 200, {"tools": [tool.describe() for name, tool in sorted(self.tools.items()) if allowed is None or name in allowed]}
        if kind == "tool.call":
            return 200, self._call(envelope, ctx)
        if kind == "event":
            if self.on_event:
                self.on_event(envelope, ctx)
            return 200, {"ok": True}
        if kind == "llm.complete":
            if not self.on_llm:
                return 404, {"error": {"message": "this platform does not offer llm.complete"}}
            return 200, self.on_llm(envelope, ctx)
        return 400, {"error": {"message": f"unknown callback type {kind!r}"}}

    def _call(self, envelope: Dict[str, Any], ctx: CallContext) -> Dict[str, Any]:
        name = str(envelope.get("tool", ""))
        tool = self.tools.get(name)
        if tool is None or (self.catalog is not None and name not in set(self.catalog(ctx))):
            return {"error": {"message": f"there is no tool {name}", "code": "not_found"}}
        try:
            return {"output": tool.fn(envelope.get("args") or {}, ctx)}
        except ToolError as error:
            out: Dict[str, Any] = {"message": error.message}
            if error.code:
                out["code"] = error.code
            if error.retry_after_s is not None:
                out["retry_after_s"] = error.retry_after_s
            return {"error": out}

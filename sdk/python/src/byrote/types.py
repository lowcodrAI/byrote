"""Types for the byrote v1 protocol, generated from protocol/v1/schemas by protocol/v1/gen/python.mjs. Do not edit."""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, TypedDict, Union


class Approval(TypedDict, total=False):
    """A version to activate, or a pause in a run. GET /approvals/{id} adds the verification report and the diff to the parent version.

    Required: id, kind, workflow, version, status, title, created_at.
    """

    id: str
    kind: Literal["version", "step"]
    reason: str
    workflow: str
    version: int
    run_id: Optional[str]
    title: str
    details: Any
    status: Literal["pending", "approved", "rejected"]
    decided_by: Optional[str]
    note: Optional[str]
    created_at: int
    decided_at: Optional[int]
    verification: Any
    diff: Optional[str]
    source: str


class Callback(TypedDict, total=False):
    """PUT /v1/callback. byrote signs with the first secret.

    Required: url, secrets.
    """

    url: str
    secrets: List[str]


class CodeFirstDraft(TypedDict, total=False):
    """A module the tenant's model wrote and ran with its writes held. Nothing in it has been written. The result of a code-first job, and of GET /code-first/{id}.

    Required: id, name, status, task, source, held_writes, reads, tries, journal.
    """

    id: str
    name: str
    status: Literal["held", "sending", "sent", "failed", "refused"]
    task: str
    model: str
    source: str
    held_writes: List[Dict[str, Any]]
    reads: List[Dict[str, Any]]
    output: Any
    tries: int
    cost_usd: Optional[float]
    outcome: Any
    journal: List[Dict[str, Any]]


class Decision(TypedDict, total=False):
    """POST /approvals/{id}/decide.

    Required: approved, by.
    """

    approved: bool
    by: str
    note: str
    response: Any


class Event(TypedDict, total=False):
    """Sent at least once from a durable outbox. The id, and Byrote-Delivery, are the same on every retry.

    Required: type, id, tenant, event.
    """

    type: Literal["event"]
    id: str
    tenant: str
    event: str
    actor: Optional[str]


class Job(TypedDict, total=False):
    """Compile, verify, repair and code-first recording run as jobs. A job stays running until it has ended; waiting says that it is in line for a slot and has not begun.

    Required: id, kind, status.
    """

    id: str
    kind: Literal["compile", "verify", "repair", "code-first", "code-first-send"]
    status: Literal["running", "succeeded", "failed"]
    waiting: bool
    result: Any
    error: Optional[Dict[str, Any]]
    created_at: int
    ended_at: Optional[int]


class LlmComplete(TypedDict, total=False):
    """One turn on the platform's model. byrote keeps the agent loop.

    Required: type, id, tenant, purpose, system, messages, max_tokens.
    """

    type: Literal["llm.complete"]
    id: str
    tenant: str
    actor: Optional[str]
    purpose: Literal["step", "compile", "agent"]
    system: str
    messages: List[Union[Dict[str, Any], Dict[str, Any]]]
    tools: List[Dict[str, Any]]
    output_schema: Dict[str, Any]
    max_tokens: int


class LlmCompleteReply(TypedDict, total=False):
    """A cost is counted only when cost_usd is given.

    Required: content, model, usage.
    """

    content: str
    tool_calls: List["LlmToolCall"]
    model: str
    usage: "LlmCompleteReplyUsage"
    cost_usd: Optional[float]


class LlmCompleteReplyUsage(TypedDict, total=False):
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_write_tokens: int


class LlmToolCall(TypedDict, total=False):
    """A tool the model asks for, by its namespaced name.

    Required: id, name, args.
    """

    id: str
    name: str
    args: Any


class Problem(TypedDict, total=False):
    """An error answer, RFC 9457, with a stable byrote error code.

    Required: status, code, detail.
    """

    type: str
    title: str
    status: int
    code: str
    detail: str


class RecordingCall(TypedDict, total=False):
    """POST /recordings/{id}/calls: one call the platform's agent made, with its real output.

    Required: tool.
    """

    tool: str
    args: Any
    output: Any
    error: str
    duration_ms: int


class Run(TypedDict, total=False):
    """One run of one version.

    Required: id, workflow, version, status, trigger, actor, created_at, attempts.
    """

    id: str
    workflow: str
    version: int
    status: Literal["pending", "running", "waiting", "completed", "failed"]
    trigger: str
    actor: Optional[str]
    input: Any
    output: Any
    error: Optional[Dict[str, Any]]
    created_at: int
    started_at: Optional[int]
    ended_at: Optional[int]
    active_ms: int
    attempts: int
    completed_by: Optional[Literal["script", "agent"]]
    fallback: Optional[Dict[str, Any]]


class StartRun(TypedDict, total=False):
    """POST /workflows/{name}/runs.

    Required: none.
    """

    input: Any
    dedupe_key: str
    actor: str


class TenantConfig(TypedDict, total=False):
    """PUT /config. Secrets are never returned: an MCP server takes a URL only.

    Required: none.
    """

    policy: "TenantConfigPolicy"
    limits: "TenantConfigLimits"
    tools: "TenantConfigTools"
    effects: Dict[str, Literal["read", "write"]]
    idempotent: List[str]
    retention_days: int
    triggers: Dict[str, "Trigger"]
    llm: Literal["callback", "byrote"]
    on_failure: Union[Literal["agent", "fail"], Dict[str, Literal["agent", "fail"]]]


class TenantConfigPolicy(TypedDict, total=False):
    rules: List[Dict[str, Any]]
    defaults: Any


class TenantConfigLimits(TypedDict, total=False):
    wallMs: int
    memoryMb: int
    maxToolCalls: int


class TenantConfigTools(TypedDict, total=False):
    callback: bool
    mcp: Dict[str, Dict[str, Any]]


class ToolCall(TypedDict, total=False):
    """Run one call with the tenant's or the user's credentials. idempotency_key is the same for one tenant, run and step, every time. For a tool marked idempotent, a later step that makes the same write again, after a try that ended without an answer, carries the key of that try.

    Required: type, id, tenant, tool, args, effect.
    """

    type: Literal["tool.call"]
    id: str
    tenant: str
    actor: Optional[str]
    run_id: str
    step: int
    tool: str
    args: Any
    effect: Literal["read", "write"]
    idempotency_key: str


class ToolError(TypedDict, total=False):
    """An error reply means the call had no effect.

    Required: message.
    """

    message: str
    code: str
    retry_after_s: float


class Tool(TypedDict, total=False):
    """A tool the platform offers. A missing effect means write.

    Required: name, input_schema.
    """

    name: str
    description: str
    input_schema: Dict[str, Any]
    output_schema: Dict[str, Any]
    effect: Literal["read", "write"]
    idempotent: bool


class ToolsList(TypedDict, total=False):
    """byrote asks which tools a tenant, or one of its users, has.

    Required: type, id, tenant.
    """

    type: Literal["tools.list"]
    id: str
    tenant: str
    actor: Optional[str]


class ToolsListReply(TypedDict, total=False):
    """The catalog.

    Required: tools.
    """

    tools: List["Tool"]


class ToolCallReply1(TypedDict, total=False):
    output: Any


class ToolCallReply2(TypedDict, total=False):
    error: "ToolError"


ToolCallReply = Union["ToolCallReply1", "ToolCallReply2"]
"""Either the output, or an error that means nothing happened. A write that partly happened is never an error."""


class Trigger1(TypedDict, total=False):
    type: Literal["manual"]


class Trigger2(TypedDict, total=False):
    type: Literal["cron"]
    schedule: str
    timezone: str
    catchUp: bool


class Trigger3(TypedDict, total=False):
    type: Literal["webhook"]


class Trigger4(TypedDict, total=False):
    type: Literal["poll"]
    tool: str
    args: Any
    everySeconds: int
    itemsPath: str
    idPath: str
    skipExisting: bool


Trigger = Union["Trigger1", "Trigger2", "Trigger3", "Trigger4"]
"""When a workflow runs."""

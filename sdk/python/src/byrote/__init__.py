"""byrote for agent platforms: the v1 protocol client, signature checks and the callback handler."""

from .client import Client, Tenant
from .types import Approval, CodeFirstDraft, Event, Job, LlmComplete, LlmCompleteReply, Run, TenantConfig, ToolCall, ToolCallReply, ToolsList, Trigger
from .errors import AuthRequired, ByroteError, RateLimited, ToolError
from .platform import CallContext, Platform, Tool
from .recorder import Recorder
from .signature import SignatureError, sign, sign_hook, verify_signature

__all__ = [
    "Approval", "AuthRequired", "ByroteError", "CallContext", "Client", "CodeFirstDraft", "Event", "Job", "LlmComplete", "LlmCompleteReply", "Platform",
    "RateLimited", "Recorder", "TenantConfig", "ToolCall", "ToolCallReply", "ToolsList", "Trigger",
    "Run", "SignatureError", "Tenant", "Tool", "ToolError", "sign", "sign_hook", "verify_signature",
]
__version__ = "0.2.1"

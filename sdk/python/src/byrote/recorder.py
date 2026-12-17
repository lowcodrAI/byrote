"""Record what your own agent does, as it does it, so byrote can compile it."""

from __future__ import annotations

import time
from typing import Any, Callable, Optional

from .client import Tenant


class Recorder:
    """
    with Recorder(client.tenant("acme"), "weekly-report", task="...", actor="u_42") as rec:
        rows = rec.call("crm.contacts", {}, lambda args: crm.contacts(**args))
    rec.trace_id  # compile it next

    byrote checks each call against the tenant's tool catalog as it arrives, and refuses the whole
    recording (RECORDING_REFUSED) if one is not in it.
    """

    def __init__(self, tenant: Tenant, name: str, task: Optional[str] = None, actor: Optional[str] = None) -> None:
        self.tenant = tenant
        self.name = name
        self.task = task
        self.actor = actor
        self.id: Optional[str] = None
        self.trace_id: Optional[str] = None
        self.result = ""

    def __enter__(self) -> "Recorder":
        self.id = self.tenant.start_recording(self.name, self.task, self.actor)
        return self

    def call(self, tool: str, args: Any, run: Callable[[Any], Any]) -> Any:
        """Runs `run(args)` and records the call with its output, or with its error, which is raised again."""
        assert self.id, "use Recorder in a with block"
        started = time.monotonic()
        try:
            output = run(args)
        except Exception as error:
            self.tenant.record_call(self.id, tool, args, error=str(error), duration_ms=int((time.monotonic() - started) * 1000))
            raise
        self.tenant.record_call(self.id, tool, args, output=output, duration_ms=int((time.monotonic() - started) * 1000))
        return output

    def __exit__(self, kind: Any, error: Any, tb: Any) -> None:
        if kind is None and self.id:
            self.trace_id = self.tenant.stop_recording(self.id, self.result)

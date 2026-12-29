"""A typed client for the byrote control API. Standard library only."""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Union

from .errors import ByroteError
from .types import Approval, CodeFirstDraft, Job, Run, TenantConfig, Trigger


@dataclass
class Client:
    """`Client("http://localhost:8321", api_key)`, then `client.tenant("acme").start_run(...)`."""

    base_url: str
    api_key: str
    timeout: float = 30.0

    def request(self, method: str, path: str, body: Any = None) -> Any:
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.base_url.rstrip("/") + path, data=data, method=method)
        req.add_header("authorization", f"Bearer {self.api_key}")
        if data is not None:
            req.add_header("content-type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as response:
                text = response.read().decode()
                return json.loads(text) if text else None
        except urllib.error.HTTPError as error:
            text = error.read().decode()
            try:
                problem = json.loads(text) if text else {}
            except ValueError:
                problem = {"detail": text}
            raise ByroteError(error.code, problem.get("code", "STATE"), problem.get("detail", error.reason), problem) from None

    def health(self) -> Dict[str, Any]:
        return self.request("GET", "/v1/health")

    def set_callback(self, url: str, secrets: List[str]) -> None:
        self.request("PUT", "/v1/callback", {"url": url, "secrets": secrets})

    def tenant(self, tenant_id: str) -> "Tenant":
        return Tenant(self, tenant_id)


@dataclass
class Tenant:
    client: Client
    id: str

    def _path(self, path: str) -> str:
        return f"/v1/tenants/{urllib.parse.quote(self.id, safe='')}{path}"

    def _call(self, method: str, path: str, body: Any = None) -> Any:
        return self.client.request(method, self._path(path), body)

    # config and erasure
    def config(self) -> TenantConfig:
        return self._call("GET", "/config")

    def set_config(self, config: TenantConfig) -> TenantConfig:
        return self._call("PUT", "/config", config)

    def erase(self) -> Dict[str, Any]:
        """Deletes every row of this tenant, and its durable-engine records."""
        return self._call("DELETE", "")

    # recording
    def start_recording(self, name: str, task: Optional[str] = None, actor: Optional[str] = None) -> str:
        body: Dict[str, Any] = {"name": name}
        if task:
            body["task"] = task
        if actor:
            body["actor"] = actor
        return self._call("POST", "/recordings", body)["id"]

    def record_call(self, recording_id: str, tool: str, args: Any, output: Any = None, error: Optional[str] = None, duration_ms: int = 0) -> int:
        body: Dict[str, Any] = {"tool": tool, "args": args, "duration_ms": duration_ms}
        if error is not None:
            body["error"] = error
        else:
            body["output"] = output
        return self._call("POST", f"/recordings/{recording_id}/calls", body)["seq"]

    def stop_recording(self, recording_id: str, result: str = "") -> str:
        return self._call("POST", f"/recordings/{recording_id}/stop", {"result": result})["trace_id"]

    def trace(self, trace_id: str) -> Dict[str, Any]:
        return self._call("GET", f"/traces/{trace_id}")

    # compile, verify, jobs
    def compile(self, workflow: str, trace_id: Union[str, List[str]], trigger: Optional[Dict[str, Any]] = None, only: bool = False) -> str:
        """Compiles from the workflow's recordings and the ones named here. They join it once the version passes."""
        body: Dict[str, Any] = {"trace_ids": [trace_id] if isinstance(trace_id, str) else list(trace_id)}
        if trigger:
            body["trigger"] = trigger
        if only:
            body["only"] = True
        return self._call("POST", f"/workflows/{workflow}/compile", body)["job_id"]

    # code-first: the tenant's model writes the module; its writes wait for a person
    def code_first(self, name: str, task: str, max_tries: Optional[int] = None) -> str:
        """A job: the model writes the module and runs it, reads live and writes held. Its result is the draft. Nothing is written yet."""
        body: Dict[str, Any] = {"name": name, "task": task}
        if max_tries:
            body["max_tries"] = max_tries
        return self._call("POST", "/code-first", body)["job_id"]

    def draft(self, draft_id: str) -> CodeFirstDraft:
        return self._call("GET", f"/code-first/{draft_id}")

    def send_draft(self, draft_id: str, by: str, trigger: Optional[Dict[str, Any]] = None) -> str:
        """A person confirmed the draft's writes: they go out once, then the module is verified. A job; needs the approver key if the server has one."""
        body: Dict[str, Any] = {"by": by}
        if trigger:
            body["trigger"] = trigger
        return self._call("POST", f"/code-first/{draft_id}/send", body)["job_id"]

    def refuse_draft(self, draft_id: str, by: Optional[str] = None) -> CodeFirstDraft:
        return self._call("POST", f"/code-first/{draft_id}/refuse", {"by": by} if by else {})

    def recordings(self, workflow: str) -> List[Dict[str, Any]]:
        return self._call("GET", f"/workflows/{workflow}/recordings")["items"]

    def drop_recording(self, workflow: str, trace_id: str) -> None:
        self._call("DELETE", f"/workflows/{workflow}/recordings/{trace_id}")

    def verify(self, workflow: str, version: int, live: bool = False) -> str:
        return self._call("POST", f"/workflows/{workflow}/versions/{version}/verify", {"live": live})["job_id"]

    def job(self, job_id: str) -> Job:
        return self._call("GET", f"/jobs/{job_id}")

    def wait_job(self, job_id: str, timeout: float = 600, every: float = 0.5) -> Job:
        import time

        deadline = time.monotonic() + timeout
        while True:
            found = self.job(job_id)
            if found["status"] != "running":
                return found
            if time.monotonic() > deadline:
                raise TimeoutError(f"job {job_id} is still {'waiting for a slot' if found.get('waiting') else 'running'}")
            time.sleep(every)

    # workflows and versions
    def workflows(self) -> List[Dict[str, Any]]:
        return self._call("GET", "/workflows")["items"]

    def versions(self, workflow: str) -> List[Dict[str, Any]]:
        return self._call("GET", f"/workflows/{workflow}/versions")["items"]

    def version(self, workflow: str, version: int) -> Dict[str, Any]:
        return self._call("GET", f"/workflows/{workflow}/versions/{version}")

    # approvals
    def approvals(self, status: Optional[str] = None) -> List[Approval]:
        return self._call("GET", "/approvals" + (f"?status={status}" if status else ""))["items"]

    def approval(self, approval_id: str) -> Approval:
        """With the verification report and the diff to the parent version, for a person to judge."""
        return self._call("GET", f"/approvals/{approval_id}")

    def decide(self, approval_id: str, approved: bool, by: str, note: Optional[str] = None, response: Any = None) -> Approval:
        body: Dict[str, Any] = {"approved": approved, "by": by}
        if note:
            body["note"] = note
        if response is not None:
            body["response"] = response
        return self._call("POST", f"/approvals/{approval_id}/decide", body)

    # runs
    def start_run(self, workflow: str, input: Any = None, dedupe_key: Optional[str] = None, actor: Optional[str] = None) -> Run:
        body: Dict[str, Any] = {"input": input if input is not None else {}}
        if dedupe_key:
            body["dedupe_key"] = dedupe_key
        if actor:
            body["actor"] = actor
        return self._call("POST", f"/workflows/{workflow}/runs", body)

    def run(self, run_id: str) -> Run:
        return self._call("GET", f"/runs/{run_id}")

    def runs(self, workflow: Optional[str] = None, status: Optional[str] = None, limit: int = 50) -> List[Run]:
        query = urllib.parse.urlencode({k: v for k, v in {"workflow": workflow, "status": status, "limit": limit}.items() if v is not None})
        return self._call("GET", f"/runs?{query}")["items"]

    def wait_run(self, run_id: str, timeout: float = 300, every: float = 0.25) -> Run:
        """Until the run completes, fails, or waits for a person."""
        import time

        deadline = time.monotonic() + timeout
        while True:
            found = self.run(run_id)
            if found["status"] in ("completed", "failed", "waiting"):
                return found
            if time.monotonic() > deadline:
                raise TimeoutError(f"run {run_id} is still {found['status']}")
            time.sleep(every)

    def resume(self, run_id: str) -> Run:
        return self._call("POST", f"/runs/{run_id}/resume", {})

    def timeline(self, run_id: str) -> Dict[str, Any]:
        return self._call("GET", f"/runs/{run_id}/timeline")

    def receipt(self, workflow: str) -> Dict[str, Any]:
        return self._call("GET", f"/workflows/{workflow}/receipt")

    # triggers
    def trigger(self, workflow: str) -> Dict[str, Any]:
        return self._call("GET", f"/workflows/{workflow}/trigger")

    def set_trigger(self, workflow: str, trigger: Trigger) -> Dict[str, Any]:
        return self._call("PUT", f"/workflows/{workflow}/trigger", trigger)

    def schedule(self, workflow: str, cron: str, timezone: str = "UTC") -> Dict[str, Any]:
        return self.set_trigger(workflow, {"type": "cron", "schedule": cron, "timezone": timezone})

    def clear_trigger(self, workflow: str) -> None:
        self._call("DELETE", f"/workflows/{workflow}/trigger")

    # investigations
    def investigations(self) -> List[Dict[str, Any]]:
        return self._call("GET", "/investigations")["items"]

    def repair(self, investigation_id: str) -> str:
        return self._call("POST", f"/investigations/{investigation_id}/repair", {})["job_id"]

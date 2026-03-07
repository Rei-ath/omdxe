#!/usr/bin/env python3
from collections import deque
import json
import os
import socket
import subprocess
import threading
import time
import re
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.abspath(__file__))
HOST = "::"
PORT = 8000
DEFAULT_SESSION_ID = "omdxe"
APP_SERVER_STATE_PATH = os.path.join(ROOT, ".omdxe_thread_state.json")


class ProgressTracker:
    def __init__(self):
        self._lock = threading.Lock()
        self._next_id = 1
        self._runs = {}
        self._run_order = []

    def start(self, *, message: str, session_id: str, resume_last: bool, cmd: list[str]):
        with self._lock:
            run_id = self._next_id
            self._next_id += 1

            run = {
                "id": run_id,
                "status": "running",
                "started_at": time.time(),
                "finished_at": None,
                "pid": None,
                "message": message,
                "session_id": session_id,
                "resume_last": bool(resume_last),
                "cmd": list(cmd),
                "thread_id": None,
                "events_seen": 0,
                "messages": [],
                "final_message": "",
                "returncode": None,
                "error": "",
                "lines": [],
            }

            self._runs[run_id] = run
            self._run_order.append(run_id)
            self._trim_locked()
            return run_id

    def set_pid(self, run_id: int, pid: int):
        with self._lock:
            run = self._runs.get(run_id)
            if not run:
                return
            run["pid"] = int(pid)

    def set_thread_id(self, run_id: int, thread_id: str):
        with self._lock:
            run = self._runs.get(run_id)
            if not run:
                return
            run["thread_id"] = str(thread_id or "").strip() or run.get("thread_id")

    def append_line(self, run_id: int, stream: str, raw_line: str):
        line = raw_line.rstrip("\r\n")
        if not line:
            return

        with self._lock:
            run = self._runs.get(run_id)
            if not run:
                return

            run["lines"].append(
                {
                    "ts": time.time(),
                    "stream": stream,
                    "line": line,
                }
            )

            self._apply_event_locked(run, line)

    def finish(self, run_id: int, *, status: str, returncode=None, error: str = "", parsed=None):
        with self._lock:
            run = self._runs.get(run_id)
            if not run:
                return

            run["status"] = status
            run["finished_at"] = time.time()
            run["returncode"] = returncode
            run["error"] = error or ""

            if parsed:
                if parsed.get("thread_id"):
                    run["thread_id"] = parsed.get("thread_id")
                run["events_seen"] = max(run.get("events_seen", 0), int(parsed.get("events_seen", 0)))
                if parsed.get("messages"):
                    run["messages"] = list(parsed["messages"])
                run["final_message"] = str(parsed.get("final_message", ""))

    def snapshot(self):
        with self._lock:
            ordered = [self._serialize_locked(self._runs[run_id]) for run_id in self._run_order if run_id in self._runs]

        active = [run for run in ordered if run["status"] == "running"]
        recent = [run for run in ordered if run["status"] != "running"]

        return {
            "active": active,
            "recent": list(reversed(recent)),
        }

    def get(self, run_id: int, *, line_offset: int = 0):
        with self._lock:
            run = self._runs.get(run_id)
            if not run:
                return None
            return self._serialize_locked(run, line_offset=line_offset)

    def _serialize_locked(self, run, *, line_offset: int = 0):
        offset = max(0, min(int(line_offset), len(run["lines"])))
        return {
            "id": run["id"],
            "status": run["status"],
            "started_at": run["started_at"],
            "finished_at": run["finished_at"],
            "pid": run["pid"],
            "message": run["message"],
            "session_id": run["session_id"],
            "resume_last": run["resume_last"],
            "thread_id": run["thread_id"],
            "events_seen": run["events_seen"],
            "messages": list(run["messages"]),
            "final_message": run["final_message"],
            "returncode": run["returncode"],
            "error": run["error"],
            "line_count": len(run["lines"]),
            "line_offset": offset,
            "lines": list(run["lines"][offset:]),
        }

    def _apply_event_locked(self, run, line: str):
        if not line.startswith("{"):
            return

        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            return

        run["events_seen"] += 1
        ev_type = event.get("type")

        if ev_type == "thread.started":
            run["thread_id"] = event.get("thread_id") or run.get("thread_id")
            return

        if ev_type == "item.completed":
            item = event.get("item") or {}
            if item.get("type") == "agent_message":
                text = item.get("text")
                if text:
                    run["messages"].append(str(text))
                    run["final_message"] = run["messages"][-1]

    def _trim_locked(self):
        # Keep full in-memory history by user request (no cap).
        return


PROGRESS = ProgressTracker()


class _RpcWaiter:
    def __init__(self):
        self.event = threading.Event()
        self.result = None
        self.error = None


class CodexAppServerBridge:
    def __init__(self):
        self._lock = threading.RLock()
        self._proc = None
        self._stdout_thread = None
        self._stderr_thread = None
        self._initialized = False
        self._startup_event = None
        self._next_request_id = 1
        self._waiters = {}
        self._run_state = {}
        self._turn_to_run = {}
        self._thread_pending_runs = {}
        self._loaded_threads = set()
        self._session_threads = self._load_thread_state()

    def describe_command(self, session_id: str, resume_last: bool):
        action = "resume" if resume_last else "new"
        return ["codex", "app-server", "persistent", action, str(session_id or DEFAULT_SESSION_ID)]

    def execute_run(self, run_id: int, message: str, session_id: str, resume_last: bool, timeout_s: int):
        try:
            self._ensure_started()
            thread_id = self._ensure_thread(session_id, resume_last)
            PROGRESS.set_pid(run_id, self._pid())
            PROGRESS.set_thread_id(run_id, thread_id)
            PROGRESS.append_line(run_id, "stdout", json.dumps({"type": "thread.started", "thread_id": thread_id}))
            state = self._register_run(run_id, thread_id)

            response = self._send_request(
                "turn/start",
                _build_app_server_turn_start_params(thread_id, message),
                timeout=min(30, max(10, int(timeout_s))),
            )
            turn = response.get("turn") or {}
            turn_id = str(turn.get("id") or "").strip()
            if not turn_id:
                raise RuntimeError("turn/start returned no turn id")

            self._bind_turn(run_id, thread_id, turn_id)
            PROGRESS.append_line(run_id, "stdout", json.dumps({"type": "turn.started", "turn_id": turn_id}))

            if not state["event"].wait(timeout_s):
                self._interrupt_turn(turn_id)
                snapshot = PROGRESS.get(run_id) or {}
                if snapshot.get("status") == "running":
                    PROGRESS.finish(run_id, status="timeout", error="codex request timed out")
                return self._snapshot_result(run_id)

            return self._snapshot_result(run_id)
        except RuntimeError as exc:
            snapshot = PROGRESS.get(run_id) or {}
            if snapshot.get("status") == "running":
                PROGRESS.finish(run_id, status="failed", error=str(exc))
            return {
                "ok": False,
                "http_status": HTTPStatus.INTERNAL_SERVER_ERROR,
                "error": str(exc),
                "returncode": None,
                "parsed": {},
            }
        finally:
            self._cleanup_run(run_id)

    def _pid(self):
        with self._lock:
            if not self._proc:
                return 0
            return int(self._proc.pid or 0)

    def _ensure_started(self):
        while True:
            startup_event = None
            needs_init = False

            with self._lock:
                if self._proc and self._proc.poll() is None and self._initialized:
                    return
                if self._startup_event is not None:
                    startup_event = self._startup_event
                else:
                    self._teardown_locked("codex app-server restarting")
                    try:
                        proc = subprocess.Popen(
                            ["codex", "app-server", "--listen", "stdio://"],
                            cwd=ROOT,
                            text=True,
                            stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE,
                            bufsize=1,
                        )
                    except FileNotFoundError as exc:
                        raise RuntimeError("codex binary not found") from exc
                    except OSError as exc:
                        raise RuntimeError(f"failed to launch codex app-server: {exc}") from exc

                    self._proc = proc
                    self._initialized = False
                    self._startup_event = threading.Event()
                    startup_event = self._startup_event
                    self._stdout_thread = threading.Thread(target=self._pump_stdout, daemon=True)
                    self._stderr_thread = threading.Thread(target=self._pump_stderr, daemon=True)
                    self._stdout_thread.start()
                    self._stderr_thread.start()
                    needs_init = True

            if not needs_init:
                if startup_event is not None:
                    startup_event.wait(20)
                continue

            try:
                self._send_request(
                    "initialize",
                    {
                        "clientInfo": {
                            "name": "omdxe",
                            "title": "omdxe",
                            "version": "0.1.0",
                        },
                        "capabilities": None,
                    },
                    timeout=15,
                )
                self._send_notification("initialized", None)
            except Exception:
                with self._lock:
                    self._teardown_locked("codex app-server initialize failed")
                    if self._startup_event is startup_event:
                        self._startup_event = None
                        startup_event.set()
                raise

            with self._lock:
                self._initialized = True
                if self._startup_event is startup_event:
                    self._startup_event = None
                    startup_event.set()
            return

    def _pump_stdout(self):
        proc = None
        with self._lock:
            proc = self._proc
        if not proc or not proc.stdout:
            return

        for raw in iter(proc.stdout.readline, ""):
            line = raw.rstrip("\r\n")
            if not line:
                continue
            try:
                payload = json.loads(line)
            except json.JSONDecodeError:
                continue

            if "id" in payload and "method" not in payload:
                self._handle_rpc_response(payload)
                continue
            if "id" in payload and "method" in payload:
                self._handle_server_request(payload)
                continue
            if "method" in payload:
                self._handle_notification(payload)

        with self._lock:
            self._teardown_locked("codex app-server disconnected")

    def _pump_stderr(self):
        proc = None
        with self._lock:
            proc = self._proc
        if not proc or not proc.stderr:
            return

        for raw in iter(proc.stderr.readline, ""):
            line = raw.rstrip("\r\n")
            if _should_hide_live_line("stderr", line):
                continue
            print(line, flush=True)

    def _handle_rpc_response(self, payload):
        waiter = None
        with self._lock:
            waiter = self._waiters.pop(payload.get("id"), None)
        if not waiter:
            return
        waiter.result = payload.get("result")
        waiter.error = payload.get("error")
        waiter.event.set()

    def _handle_server_request(self, payload):
        method = str(payload.get("method") or "").strip()
        request_id = payload.get("id")
        if request_id is None:
            return

        if method == "item/commandExecution/requestApproval":
            self._send_rpc_result(request_id, {"decision": "accept"})
            return
        if method == "item/fileChange/requestApproval":
            self._send_rpc_result(request_id, {"decision": "accept"})
            return
        if method == "item/tool/requestUserInput":
            self._send_rpc_result(request_id, {"answers": {}})
            return
        if method == "item/tool/call":
            self._send_rpc_result(request_id, {"success": False, "contentItems": []})
            return
        if method == "applyPatchApproval":
            self._send_rpc_result(request_id, {"decision": "approved"})
            return
        if method == "execCommandApproval":
            self._send_rpc_result(request_id, {"decision": "approved"})
            return
        self._send_rpc_error(request_id, -32601, f"unsupported server request: {method}")

    def _handle_notification(self, payload):
        method = str(payload.get("method") or "").strip()
        params = payload.get("params") or {}

        if method == "thread/started":
            thread = params.get("thread") or {}
            thread_id = str(thread.get("id") or "").strip()
            if thread_id:
                with self._lock:
                    self._loaded_threads.add(thread_id)
            return

        if method == "turn/started":
            thread_id = str(params.get("threadId") or "").strip()
            turn = params.get("turn") or {}
            turn_id = str(turn.get("id") or "").strip()
            run_id = self._resolve_run_id(thread_id=thread_id, turn_id=turn_id)
            if run_id is None:
                return
            self._bind_turn(run_id, thread_id, turn_id)
            return

        if method == "item/agentMessage/delta":
            run_id = self._resolve_run_id(
                thread_id=str(params.get("threadId") or "").strip(),
                turn_id=str(params.get("turnId") or "").strip(),
            )
            delta = str(params.get("delta") or "")
            if run_id is not None and delta:
                PROGRESS.append_line(run_id, "stdout", json.dumps({"type": "response.output_text.delta", "delta": delta}))
            return

        if method == "item/completed":
            run_id = self._resolve_run_id(
                thread_id=str(params.get("threadId") or "").strip(),
                turn_id=str(params.get("turnId") or "").strip(),
            )
            if run_id is None:
                return
            item = params.get("item") or {}
            if str(item.get("type") or "") == "agentMessage":
                PROGRESS.append_line(
                    run_id,
                    "stdout",
                    json.dumps(
                        {
                            "type": "item.completed",
                            "item": {
                                "type": "agent_message",
                                "text": str(item.get("text") or ""),
                            },
                        }
                    ),
                )
            return

        if method == "item/commandExecution/outputDelta":
            run_id = self._resolve_run_id(
                thread_id=str(params.get("threadId") or "").strip(),
                turn_id=str(params.get("turnId") or "").strip(),
            )
            delta = str(params.get("delta") or "")
            if run_id is not None and delta:
                PROGRESS.append_line(run_id, "stdout", json.dumps({"type": "command.output.delta", "delta": delta}))
            return

        if method == "item/fileChange/outputDelta":
            run_id = self._resolve_run_id(
                thread_id=str(params.get("threadId") or "").strip(),
                turn_id=str(params.get("turnId") or "").strip(),
            )
            delta = str(params.get("delta") or "")
            if run_id is not None and delta:
                PROGRESS.append_line(run_id, "stdout", json.dumps({"type": "file.change.delta", "delta": delta}))
            return

        if method == "error":
            thread_id = str(params.get("threadId") or "").strip()
            turn_id = str(params.get("turnId") or "").strip()
            run_id = self._resolve_run_id(thread_id=thread_id, turn_id=turn_id)
            error = params.get("error") or {}
            message = str(error.get("message") or "codex turn failed")
            if run_id is None:
                return
            PROGRESS.append_line(run_id, "stderr", message)
            with self._lock:
                state = self._run_state.get(run_id)
                if state is not None:
                    state["error"] = message
            return

        if method == "turn/completed":
            thread_id = str(params.get("threadId") or "").strip()
            turn = params.get("turn") or {}
            turn_id = str(turn.get("id") or "").strip()
            run_id = self._resolve_run_id(thread_id=thread_id, turn_id=turn_id)
            if run_id is None:
                return

            turn_status = str(turn.get("status") or "").strip()
            turn_error = turn.get("error") or {}
            message = str(turn_error.get("message") or "")
            if turn_status == "completed":
                self._mark_run_complete(run_id, "ok", "")
            elif turn_status == "interrupted":
                self._mark_run_complete(run_id, "failed", message or "turn interrupted")
            else:
                self._mark_run_complete(run_id, "failed", message or "codex turn failed")
            return

    def _send_request(self, method: str, params, timeout: int = 30):
        waiter = _RpcWaiter()
        with self._lock:
            request_id = self._next_request_id
            self._next_request_id += 1
            self._waiters[request_id] = waiter
        self._write_message({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        if not waiter.event.wait(timeout):
            with self._lock:
                self._waiters.pop(request_id, None)
            raise RuntimeError(f"{method} timed out")
        if waiter.error:
            raise RuntimeError(_format_rpc_error(waiter.error))
        return waiter.result or {}

    def _send_notification(self, method: str, params):
        payload = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        self._write_message(payload)

    def _send_rpc_result(self, request_id, result):
        self._write_message({"id": request_id, "result": result})

    def _send_rpc_error(self, request_id, code: int, message: str):
        self._write_message({"id": request_id, "error": {"code": code, "message": message}})

    def _write_message(self, payload):
        raw = json.dumps(payload, ensure_ascii=True) + "\n"
        with self._lock:
            if not self._proc or self._proc.poll() is not None or not self._proc.stdin:
                raise RuntimeError("codex app-server is not running")
            try:
                self._proc.stdin.write(raw)
                self._proc.stdin.flush()
            except OSError as exc:
                raise RuntimeError(f"failed to write to codex app-server: {exc}") from exc

    def _ensure_thread(self, session_id: str, resume_last: bool):
        session_key = str(session_id or DEFAULT_SESSION_ID)
        with self._lock:
            meta = dict(self._session_threads.get(session_key) or {})
            thread_id = str(meta.get("thread_id") or "").strip()
            if resume_last and thread_id and thread_id in self._loaded_threads:
                return thread_id

        if resume_last and meta:
            try:
                result = self._send_request("thread/resume", _build_app_server_thread_resume_params(meta), timeout=20)
                thread = result.get("thread") or {}
                return self._remember_thread(session_key, thread)
            except RuntimeError:
                pass

        result = self._send_request("thread/start", _build_app_server_thread_start_params(), timeout=20)
        thread = result.get("thread") or {}
        return self._remember_thread(session_key, thread)

    def _remember_thread(self, session_id: str, thread):
        thread_id = str(thread.get("id") or "").strip()
        if not thread_id:
            raise RuntimeError("codex app-server returned no thread id")
        thread_path = str(thread.get("path") or "").strip()
        with self._lock:
            self._loaded_threads.add(thread_id)
            self._session_threads[str(session_id)] = {
                "thread_id": thread_id,
                "path": thread_path,
            }
            self._save_thread_state_locked()
        return thread_id

    def _register_run(self, run_id: int, thread_id: str):
        with self._lock:
            state = {
                "event": threading.Event(),
                "thread_id": thread_id,
                "turn_id": "",
                "error": "",
            }
            self._run_state[run_id] = state
            self._thread_pending_runs.setdefault(thread_id, deque()).append(run_id)
            return state

    def _bind_turn(self, run_id: int, thread_id: str, turn_id: str):
        with self._lock:
            state = self._run_state.get(run_id)
            if state is None:
                return
            state["thread_id"] = thread_id
            state["turn_id"] = turn_id
            self._turn_to_run[turn_id] = run_id

    def _resolve_run_id(self, *, thread_id: str = "", turn_id: str = ""):
        with self._lock:
            if turn_id and turn_id in self._turn_to_run:
                return self._turn_to_run[turn_id]
            if thread_id:
                queue = self._thread_pending_runs.get(thread_id)
                if queue:
                    return queue[0]
        return None

    def _mark_run_complete(self, run_id: int, status: str, error: str):
        snapshot = PROGRESS.get(run_id) or {}
        if snapshot.get("status") != "running":
            with self._lock:
                state = self._run_state.get(run_id)
                if state is not None:
                    state["event"].set()
            return

        PROGRESS.finish(
            run_id,
            status=status,
            returncode=0 if status == "ok" else 1,
            error=error,
        )
        with self._lock:
            state = self._run_state.get(run_id)
            if state is not None:
                state["event"].set()

    def _snapshot_result(self, run_id: int):
        snapshot = PROGRESS.get(run_id) or {}
        status = str(snapshot.get("status") or "failed")
        return {
            "ok": status == "ok",
            "http_status": HTTPStatus.GATEWAY_TIMEOUT if status == "timeout" else HTTPStatus.OK,
            "error": str(snapshot.get("error") or ""),
            "returncode": snapshot.get("returncode"),
            "parsed": {
                "thread_id": snapshot.get("thread_id"),
                "events_seen": snapshot.get("events_seen", 0),
                "messages": list(snapshot.get("messages") or []),
                "final_message": str(snapshot.get("final_message") or ""),
                "logs": [],
            },
        }

    def _interrupt_turn(self, turn_id: str):
        if not turn_id:
            return
        try:
            self._send_request("turn/interrupt", {"turnId": turn_id}, timeout=5)
        except RuntimeError:
            return

    def _cleanup_run(self, run_id: int):
        with self._lock:
            state = self._run_state.pop(run_id, None)
            if not state:
                return
            turn_id = str(state.get("turn_id") or "").strip()
            thread_id = str(state.get("thread_id") or "").strip()
            if turn_id:
                self._turn_to_run.pop(turn_id, None)
            if thread_id:
                queue = self._thread_pending_runs.get(thread_id)
                if queue is not None:
                    try:
                        queue.remove(run_id)
                    except ValueError:
                        pass
                    if not queue:
                        self._thread_pending_runs.pop(thread_id, None)

    def _load_thread_state(self):
        try:
            with open(APP_SERVER_STATE_PATH, "r", encoding="utf-8") as handle:
                payload = json.load(handle)
        except (OSError, json.JSONDecodeError):
            return {}

        if not isinstance(payload, dict):
            return {}
        clean = {}
        for session_id, meta in payload.items():
            if not isinstance(meta, dict):
                continue
            clean[str(session_id)] = {
                "thread_id": str(meta.get("thread_id") or "").strip(),
                "path": str(meta.get("path") or "").strip(),
            }
        return clean

    def _save_thread_state_locked(self):
        tmp_path = f"{APP_SERVER_STATE_PATH}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as handle:
            json.dump(self._session_threads, handle, ensure_ascii=True, indent=2)
        os.replace(tmp_path, APP_SERVER_STATE_PATH)

    def _teardown_locked(self, reason: str):
        waiters = list(self._waiters.values())
        self._waiters.clear()
        active_runs = list(self._run_state.items())
        self._loaded_threads.clear()
        proc = self._proc
        self._proc = None
        self._initialized = False
        startup_event = self._startup_event
        self._startup_event = None

        if proc is not None:
            try:
                proc.kill()
            except OSError:
                pass

        for waiter in waiters:
            waiter.error = {"message": reason}
            waiter.event.set()

        for run_id, state in active_runs:
            snapshot = PROGRESS.get(run_id) or {}
            if snapshot.get("status") == "running":
                PROGRESS.finish(run_id, status="failed", error=reason)
            state["event"].set()
        if startup_event is not None:
            startup_event.set()


def _format_rpc_error(error):
    if isinstance(error, dict):
        message = str(error.get("message") or "").strip()
        if message:
            return message
    return str(error or "unknown rpc error")


def _build_app_server_thread_start_params():
    model = _resolve_codex_model() or None
    return {
        "model": model,
        "cwd": ROOT,
        "approvalPolicy": "never",
        "sandbox": "workspace-write",
        "personality": "pragmatic",
        "experimentalRawEvents": False,
        "persistExtendedHistory": False,
    }


def _build_app_server_thread_resume_params(meta):
    model = _resolve_codex_model() or None
    params = {
        "threadId": str(meta.get("thread_id") or "").strip(),
        "cwd": ROOT,
        "approvalPolicy": "never",
        "sandbox": "workspace-write",
        "personality": "pragmatic",
        "persistExtendedHistory": False,
    }
    path = str(meta.get("path") or "").strip()
    if path:
        params["path"] = path
    if model:
        params["model"] = model
    return params


def _build_app_server_turn_start_params(thread_id: str, message: str):
    effort = _resolve_codex_reasoning_effort() or None
    params = {
        "threadId": thread_id,
        "input": [
            {
                "type": "text",
                "text": str(message or ""),
                "text_elements": [],
            }
        ],
        "cwd": ROOT,
        "approvalPolicy": "never",
        "sandboxPolicy": {
            "type": "workspaceWrite",
            "writableRoots": [],
            "readOnlyAccess": {
                "type": "fullAccess",
            },
            "networkAccess": False,
            "excludeTmpdirEnvVar": False,
            "excludeSlashTmp": False,
        },
        "personality": "pragmatic",
    }
    if effort:
        params["effort"] = effort
    return params


APP_SERVER = CodexAppServerBridge()


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self._send_json_headers()
        self.end_headers()

    def do_GET(self):
        parsed_url = urlparse(self.path)
        path = parsed_url.path
        query = parse_qs(parsed_url.query)

        if path == "/api/health":
            self._write_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "service": "omdxe-dev-server",
                    "codex_bin": _which_codex(),
                    "model": _resolve_codex_model(),
                    "reasoning_effort": _resolve_codex_reasoning_effort(),
                },
            )
            return

        if path == "/api/progress":
            self._write_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    **PROGRESS.snapshot(),
                },
            )
            return

        if path.startswith("/api/progress/"):
            run_id_text = path.removeprefix("/api/progress/").strip("/")
            try:
                run_id = int(run_id_text)
            except ValueError:
                self._write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "invalid run id"})
                return

            line_offset = 0
            if "after_line" in query:
                try:
                    line_offset = max(0, int(query["after_line"][0]))
                except (TypeError, ValueError, IndexError):
                    self._write_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "after_line must be a non-negative integer"},
                    )
                    return

            run = PROGRESS.get(run_id, line_offset=line_offset)
            if not run:
                self._write_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "run not found", "run_id": run_id})
                return

            self._write_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "run": run,
                },
            )
            return

        if path in ("/ps", "/ps/"):
            self._serve_ps_page()
            return

        super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path

        if path == "/api/codex/start":
            self._handle_codex_start()
            return

        if path == "/api/codex/send":
            self._handle_codex_send()
            return

        self._write_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})

    def _serve_ps_page(self):
        page_path = os.path.join(ROOT, "ps.html")
        if not os.path.exists(page_path):
            self._write_json(
                HTTPStatus.NOT_FOUND,
                {"ok": False, "error": "ps.html not found"},
            )
            return

        with open(page_path, "rb") as handle:
            body = handle.read()

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle_codex_start(self):
        try:
            message, resume_last, session_id, timeout_s = self._read_codex_payload()
        except ValueError as exc:
            self._write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return

        cmd = APP_SERVER.describe_command(session_id, resume_last)
        run_id = PROGRESS.start(
            message=message,
            session_id=session_id,
            resume_last=resume_last,
            cmd=cmd,
        )

        worker = threading.Thread(
            target=APP_SERVER.execute_run,
            args=(run_id, message, session_id, resume_last, timeout_s),
            daemon=True,
        )
        worker.start()

        self._write_json(
            HTTPStatus.ACCEPTED,
            {
                "ok": True,
                "accepted": True,
                "run_id": run_id,
                "resume_last": resume_last,
                "session_id": session_id,
                "timeout_s": timeout_s,
            },
        )

    def _handle_codex_send(self):
        try:
            message, resume_last, session_id, timeout_s = self._read_codex_payload()
        except ValueError as exc:
            self._write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return

        cmd = APP_SERVER.describe_command(session_id, resume_last)
        run_id = PROGRESS.start(
            message=message,
            session_id=session_id,
            resume_last=resume_last,
            cmd=cmd,
        )

        result = APP_SERVER.execute_run(run_id, message, session_id, resume_last, timeout_s)

        if result["http_status"] != HTTPStatus.OK:
            payload = {
                "ok": False,
                "error": result["error"],
                "run_id": run_id,
            }
            if result["http_status"] == HTTPStatus.GATEWAY_TIMEOUT:
                payload["timeout_s"] = timeout_s
            self._write_json(result["http_status"], payload)
            return

        self._write_json(
            HTTPStatus.OK,
            {
                "ok": result["ok"],
                "returncode": result["returncode"],
                "resume_last": resume_last,
                "run_id": run_id,
                **result["parsed"],
            },
        )

    def _read_codex_payload(self):
        payload = self._read_json_body()

        message = str(payload.get("message", "")).strip()
        if not message:
            raise ValueError("message is required")

        command_prefix = str(payload.get("command_prefix", "")).strip().lower()
        if command_prefix not in ("", "om", "omxsession"):
            raise ValueError("command_prefix must be 'om'")

        resume_last = bool(payload.get("resume_last", True))
        session_id = str(payload.get("session_id", DEFAULT_SESSION_ID)).strip()

        try:
            timeout_s = int(payload.get("timeout_s", 180))
        except (TypeError, ValueError) as exc:
            raise ValueError("timeout_s must be an integer") from exc

        timeout_s = max(10, min(timeout_s, 3600))
        return message, resume_last, session_id, timeout_s

    def _read_json_body(self):
        length = self.headers.get("Content-Length")
        if not length:
            raise ValueError("missing Content-Length")

        try:
            size = int(length)
        except ValueError as exc:
            raise ValueError("invalid Content-Length") from exc

        raw = self.rfile.read(size)

        try:
            return json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError as exc:
            raise ValueError("invalid JSON body") from exc

    def _send_json_headers(self):
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _write_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=True).encode("utf-8")
        self.send_response(status)
        self._send_json_headers()
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def _execute_codex_run(run_id: int, cmd: list[str], timeout_s: int):
    attempt = _run_codex_once(run_id, cmd, timeout_s)

    if attempt["launch_error"]:
        PROGRESS.finish(run_id, status="failed", error=attempt["launch_error"])
        return {
            "ok": False,
            "http_status": HTTPStatus.INTERNAL_SERVER_ERROR,
            "error": attempt["launch_error"],
            "returncode": None,
            "parsed": {},
        }

    final = attempt
    if _should_retry_without_resume(cmd, attempt):
        fallback_cmd = _build_non_resume_cmd(cmd)
        PROGRESS.append_line(
            run_id,
            "system",
            "resume recovery: state unavailable, retrying without resume",
        )
        retry = _run_codex_once(run_id, fallback_cmd, timeout_s)
        if retry["launch_error"]:
            PROGRESS.append_line(run_id, "system", f"resume recovery failed: {retry['launch_error']}")
        else:
            final = retry

    if final["timed_out"]:
        PROGRESS.finish(
            run_id,
            status="timeout",
            error="codex request timed out",
        )
        return {
            "ok": False,
            "http_status": HTTPStatus.GATEWAY_TIMEOUT,
            "error": "codex request timed out",
            "returncode": None,
            "parsed": {},
        }

    parsed = _parse_codex_output(final["stdout"], final["stderr"])
    returncode = final["returncode"]
    run_status = "ok" if returncode == 0 else "failed"
    PROGRESS.finish(
        run_id,
        status=run_status,
        returncode=returncode,
        error="" if returncode == 0 else "codex returned non-zero exit code",
        parsed=parsed,
    )

    return {
        "ok": returncode == 0,
        "http_status": HTTPStatus.OK,
        "error": "",
        "returncode": returncode,
        "parsed": parsed,
    }


def _run_codex_once(run_id: int, cmd: list[str], timeout_s: int):
    try:
        proc = subprocess.Popen(
            cmd,
            cwd=ROOT,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=1,
        )
    except FileNotFoundError:
        return {
            "launch_error": "codex binary not found",
            "timed_out": False,
            "returncode": None,
            "stdout": "",
            "stderr": "",
        }
    except OSError as exc:
        return {
            "launch_error": f"failed to launch codex: {exc}",
            "timed_out": False,
            "returncode": None,
            "stdout": "",
            "stderr": "",
        }

    PROGRESS.set_pid(run_id, proc.pid)

    stdout_lines = []
    stderr_lines = []

    def pump(pipe, stream_name: str, sink: list[str]):
        for raw in iter(pipe.readline, ""):
            sink.append(raw)
            line = raw.rstrip("\r\n")
            if _should_hide_live_line(stream_name, line):
                continue
            PROGRESS.append_line(run_id, stream_name, raw)
        pipe.close()

    out_thread = threading.Thread(
        target=pump,
        args=(proc.stdout, "stdout", stdout_lines),
        daemon=True,
    )
    err_thread = threading.Thread(
        target=pump,
        args=(proc.stderr, "stderr", stderr_lines),
        daemon=True,
    )
    out_thread.start()
    err_thread.start()

    try:
        returncode = proc.wait(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        proc.kill()
        out_thread.join(timeout=2.0)
        err_thread.join(timeout=2.0)
        return {
            "launch_error": "",
            "timed_out": True,
            "returncode": None,
            "stdout": "".join(stdout_lines),
            "stderr": "".join(stderr_lines),
        }

    out_thread.join(timeout=2.0)
    err_thread.join(timeout=2.0)

    return {
        "launch_error": "",
        "timed_out": False,
        "returncode": returncode,
        "stdout": "".join(stdout_lines),
        "stderr": "".join(stderr_lines),
    }


def _should_retry_without_resume(cmd: list[str], attempt: dict):
    if not _is_resume_cmd(cmd):
        return False
    if attempt.get("timed_out"):
        return False
    if attempt.get("returncode") == 0:
        return False

    merged = f"{attempt.get('stderr', '')}\n{attempt.get('stdout', '')}".lower()
    recovery_tokens = (
        "state db missing rollout path",
        "rollout::list",
        "saved rollout",
        "unknown thread",
    )
    return any(token in merged for token in recovery_tokens)


def _is_resume_cmd(cmd: list[str]):
    return len(cmd) >= 3 and cmd[0] == "codex" and cmd[1] == "exec" and cmd[2] == "resume"


def _build_non_resume_cmd(cmd: list[str]):
    if not _is_resume_cmd(cmd):
        return list(cmd)

    if "--json" in cmd:
        flags_index = cmd.index("--json")
        return [cmd[0], cmd[1], *cmd[flags_index:]]

    tail = cmd[3:]
    if tail:
        tail = tail[1:]
    return [cmd[0], cmd[1], *tail]


def _should_hide_live_line(stream_name: str, line: str):
    text = str(line or "").strip()
    if not text:
        return True

    lowered = text.lower()
    if stream_name == "stderr":
        if "try_lock() not supported" in lowered and "could not update path" in lowered:
            return True
        if "codex_core::rollout::list" in lowered and "state db missing rollout path" in lowered:
            return True
        if "responses_websocket" in lowered and "426 upgrade required" in lowered:
            return True
    return False


def _which_codex():
    from shutil import which

    return which("codex")


def _read_codex_config_value(key: str):
    env_keys = {
        "model": ("CODEX_MODEL", "OPENAI_MODEL"),
        "model_reasoning_effort": ("CODEX_MODEL_REASONING_EFFORT",),
    }
    for env_key in env_keys.get(key, ()):
        value = str(os.environ.get(env_key, "")).strip()
        if value:
            return value

    config_path = os.path.expanduser("~/.codex/config.toml")
    try:
        with open(config_path, "r", encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return ""

    pattern = re.compile(rf"(?m)^\s*{re.escape(key)}\s*=\s*\"([^\"]+)\"")
    match = pattern.search(text)
    return match.group(1).strip() if match else ""


def _resolve_codex_model():
    return _read_codex_config_value("model")


def _resolve_codex_reasoning_effort():
    return _read_codex_config_value("model_reasoning_effort")


def _build_codex_cmd(message: str, resume_last: bool, session_id: str):
    common = ["--json", "--skip-git-repo-check", message]
    if resume_last:
        if session_id:
            return ["codex", "exec", "resume", session_id, *common]
        return ["codex", "exec", "resume", "--last", *common]
    return ["codex", "exec", *common]


def _parse_codex_output(stdout: str, stderr: str):
    thread_id = None
    agent_messages = []
    events_seen = 0
    logs = []

    for stream_line in (stdout + "\n" + stderr).splitlines():
        line = stream_line.strip()
        if not line:
            continue

        if line.startswith("{"):
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                logs.append(line)
                continue

            events_seen += 1
            ev_type = event.get("type")

            if ev_type == "thread.started":
                thread_id = event.get("thread_id") or thread_id

            if ev_type == "item.completed":
                item = event.get("item") or {}
                if item.get("type") == "agent_message":
                    text = item.get("text")
                    if text:
                        agent_messages.append(str(text))
            continue

        logs.append(line)

    return {
        "thread_id": thread_id,
        "events_seen": events_seen,
        "messages": agent_messages,
        "final_message": agent_messages[-1] if agent_messages else "",
        "logs": logs,
    }


class IPv6ThreadingHTTPServer(ThreadingHTTPServer):
    address_family = socket.AF_INET6

    def server_bind(self):
        try:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        except OSError:
            # Some systems do not expose or permit toggling dual-stack behavior.
            pass
        super().server_bind()


def main():
    server = IPv6ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Serving omdxe dev server on http://[{HOST}]:{PORT}")
    server.serve_forever()


if __name__ == "__main__":
    main()

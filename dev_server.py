#!/usr/bin/env python3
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

        cmd = _build_codex_cmd(message, resume_last, session_id)
        run_id = PROGRESS.start(
            message=message,
            session_id=session_id,
            resume_last=resume_last,
            cmd=cmd,
        )

        worker = threading.Thread(
            target=_execute_codex_run,
            args=(run_id, cmd, timeout_s),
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

        cmd = _build_codex_cmd(message, resume_last, session_id)
        run_id = PROGRESS.start(
            message=message,
            session_id=session_id,
            resume_last=resume_last,
            cmd=cmd,
        )

        result = _execute_codex_run(run_id, cmd, timeout_s)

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

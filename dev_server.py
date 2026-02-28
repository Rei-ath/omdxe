#!/usr/bin/env python3
import json
import os
import subprocess
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
HOST = "0.0.0.0"
PORT = 8000
DEFAULT_SESSION_ID = "shivy-omdxe"


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self._send_json_headers()
        self.end_headers()

    def do_GET(self):
        if self.path.startswith("/api/health"):
            self._write_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "service": "shivy-dev-server",
                    "codex_bin": _which_codex(),
                },
            )
            return

        super().do_GET()

    def do_POST(self):
        if self.path.startswith("/api/codex/send"):
            self._handle_codex_send()
            return

        self._write_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"})

    def _handle_codex_send(self):
        try:
            payload = self._read_json_body()
        except ValueError as exc:
            self._write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return

        message = str(payload.get("message", "")).strip()
        resume_last = bool(payload.get("resume_last", True))
        session_id = str(payload.get("session_id", DEFAULT_SESSION_ID)).strip()
        timeout_s = int(payload.get("timeout_s", 180))

        if not message:
            self._write_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "message is required"})
            return

        cmd = _build_codex_cmd(message, resume_last, session_id)

        try:
            proc = subprocess.run(
                cmd,
                cwd=ROOT,
                text=True,
                capture_output=True,
                timeout=max(10, min(timeout_s, 600)),
                check=False,
            )
        except subprocess.TimeoutExpired:
            self._write_json(
                HTTPStatus.GATEWAY_TIMEOUT,
                {
                    "ok": False,
                    "error": "codex request timed out",
                    "timeout_s": timeout_s,
                },
            )
            return
        except FileNotFoundError:
            self._write_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {
                    "ok": False,
                    "error": "codex binary not found",
                },
            )
            return

        parsed = _parse_codex_output(proc.stdout, proc.stderr)
        self._write_json(
            HTTPStatus.OK,
            {
                "ok": proc.returncode == 0,
                "returncode": proc.returncode,
                "resume_last": resume_last,
                **parsed,
            },
        )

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


def _which_codex():
    from shutil import which

    return which("codex")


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
        "logs": logs[-40:],
    }


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Serving sh-ivy dev server on http://{HOST}:{PORT}")
    server.serve_forever()


if __name__ == "__main__":
    main()

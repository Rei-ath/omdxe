import {
  OMDXE_SESSION_ID,
  RUN_POLL_INTERVAL_MS,
  RUN_POLL_TIMEOUT_MS,
  RUN_TIMEOUT_SECONDS
} from "./constants.js";
import { sleep } from "./util.js";

export async function checkBridgeHealth() {
  try {
    const response = await fetch("/api/health", { cache: "no-store" });
    if (!response.ok) {
      return null;
    }

    const payload = await response.json();
    if (!payload?.ok) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export async function startCodexRun(message, options = {}) {
  const resumeLast = options.resumeLast ?? true;
  const sessionId = options.sessionId ?? OMDXE_SESSION_ID;
  const timeoutS = Number.isFinite(options.timeoutS) ? options.timeoutS : RUN_TIMEOUT_SECONDS;
  const commandPrefix = String(options.commandPrefix || "").trim().toLowerCase();

  const response = await fetch("/api/codex/start", {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      message,
      resume_last: Boolean(resumeLast),
      session_id: String(sessionId),
      command_prefix: commandPrefix,
      timeout_s: Math.max(10, Math.floor(timeoutS))
    })
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok || !payload?.ok || !payload?.run_id) {
    const detail = payload?.error || payload?.final_message || `HTTP ${response.status}`;
    throw new Error(detail);
  }

  return payload;
}

export async function fetchRun(runId, options = {}) {
  const afterLine = Number.isFinite(options.afterLine)
    ? Math.max(0, Math.floor(options.afterLine))
    : 0;
  const query = afterLine > 0 ? `?after_line=${afterLine}` : "";
  const response = await fetch(`/api/progress/${runId}${query}`, { cache: "no-store" });
  let payload = null;

  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    throw new Error(`run #${runId} progress unavailable (HTTP ${response.status})`);
  }

  if (!payload?.ok || !payload?.run) {
    throw new Error(`run #${runId} returned invalid progress payload`);
  }

  return payload.run;
}

export async function watchCodexRun(runId, options = {}) {
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs)
    ? options.pollIntervalMs
    : RUN_POLL_INTERVAL_MS;
  const pollTimeoutMs = Number.isFinite(options.pollTimeoutMs)
    ? options.pollTimeoutMs
    : RUN_POLL_TIMEOUT_MS;
  const onLines = typeof options.onLines === "function" ? options.onLines : null;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;

  let nextLineOffset = 0;
  const started = Date.now();

  while (Date.now() - started < pollTimeoutMs) {
    const run = await fetchRun(runId, { afterLine: nextLineOffset });
    const lines = Array.isArray(run.lines) ? run.lines : [];

    if (lines.length > 0 && onLines) {
      onLines(lines, run);
    }

    if (Number.isFinite(run.line_count)) {
      nextLineOffset = Math.max(nextLineOffset, Number(run.line_count));
    } else {
      nextLineOffset += lines.length;
    }

    if (onProgress) {
      onProgress(run);
    }

    if (run.status !== "running") {
      return run;
    }

    await sleep(pollIntervalMs);
  }

  throw new Error(`run #${runId} watcher timed out`);
}

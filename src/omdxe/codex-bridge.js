import {
  OMDXE_SESSION_ID,
  RUN_POLL_INTERVAL_MS,
  RUN_POLL_TIMEOUT_MS,
  RUN_TIMEOUT_SECONDS
} from "./constants.js";
import { lineKey, sleep } from "./util.js";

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

export async function fetchRun(runId) {
  const response = await fetch(`/api/progress/${runId}`, { cache: "no-store" });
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

  let lastLineKeySeen = "";
  const started = Date.now();

  while (Date.now() - started < pollTimeoutMs) {
    const run = await fetchRun(runId);
    const lines = Array.isArray(run.lines) ? run.lines : [];
    const fresh = getFreshLines(lines, lastLineKeySeen);

    if (fresh.rotated && onLines) {
      onLines(
        [
          {
            stream: "system",
            line: "live output buffer rotated"
          }
        ],
        run
      );
    }

    if (fresh.lines.length > 0 && onLines) {
      onLines(fresh.lines, run);
    }

    if (fresh.latestLineKey) {
      lastLineKeySeen = fresh.latestLineKey;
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

function getFreshLines(lines, lastLineKeySeen) {
  if (!lines.length) {
    return {
      lines: [],
      latestLineKey: lastLineKeySeen,
      rotated: false
    };
  }

  const latestLineKey = lineKey(lines[lines.length - 1]);
  if (!lastLineKeySeen) {
    return {
      lines,
      latestLineKey,
      rotated: false
    };
  }

  let seenIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lineKey(lines[i]) === lastLineKeySeen) {
      seenIndex = i;
      break;
    }
  }

  if (seenIndex === -1) {
    return {
      lines,
      latestLineKey,
      rotated: true
    };
  }

  return {
    lines: lines.slice(seenIndex + 1),
    latestLineKey,
    rotated: false
  };
}

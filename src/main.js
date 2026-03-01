import { clearOmdxeCacheIfNeeded } from "./omdxe/cache.js";
import { startCodexRun, watchCodexRun, checkBridgeHealth } from "./omdxe/codex-bridge.js";
import { OMDXE_SESSION_ID, RUN_TIMEOUT_SECONDS } from "./omdxe/constants.js";
import { getDockDom, installKeyboardDock } from "./omdxe/dom.js";
import { createDockLogger } from "./omdxe/logger.js";
import { createRamCanvas } from "./omdxe/ram-canvas.js";
import { truncateText } from "./omdxe/util.js";

const dom = getDockDom();
const logger = createDockLogger(dom.codexLog);
const ramCanvas = createRamCanvas(dom.ramFrame);
const activeRunWatchers = new Set();

installKeyboardDock();
await clearOmdxeCacheIfNeeded();
logger.clear();

const initState = ramCanvas.init();
logger.append(initState.restored ? "system: RAM restored (persistent)." : "system: RAM initialized.");

const bridgeReady = await checkBridgeHealth();
if (bridgeReady) {
  logger.append("system: omdxe bridge ready.");
} else {
  logger.append("system: omdxe bridge not reachable. Start python3 dev_server.py.");
}

window.addEventListener("pageshow", () => {
  logger.clear();
  dom.dockInput.value = "";
});

dom.dockForm.addEventListener("submit", onDockSubmit);
dom.dockInput.addEventListener("focus", () => {
  setTimeout(() => {
    dom.dockInput.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, 90);
});

dom.ramRefresh.addEventListener("click", () => {
  ramCanvas.refresh();
  logger.append("system: out-tab refreshed.");
});

async function onDockSubmit(event) {
  event.preventDefault();

  const userMessage = dom.dockInput.value.trim();
  if (!userMessage) {
    return;
  }

  logger.append(`you: ${userMessage}`);
  dom.dockSend.disabled = true;

  try {
    const message = ramCanvas.buildEditPrompt(userMessage);
    const payload = await startCodexRun(message, {
      resumeLast: true,
      sessionId: OMDXE_SESSION_ID,
      timeoutS: RUN_TIMEOUT_SECONDS
    });

    const runId = Number(payload.run_id);
    if (!Number.isFinite(runId)) {
      throw new Error("invalid run id returned from bridge");
    }

    dom.dockInput.value = "";
    logger.append(`omdxe-run: #${runId} started`);
    void watchRunCompletion(runId);
  } catch (err) {
    logger.append(`omdxe-error: ${err.message}`);
  } finally {
    dom.dockSend.disabled = false;
    dom.dockInput.focus();
  }
}

async function watchRunCompletion(runId) {
  if (activeRunWatchers.has(runId)) {
    return;
  }
  activeRunWatchers.add(runId);

  try {
    const run = await watchCodexRun(runId, {
      onLines(lines) {
        for (const entry of lines) {
          const stream = String(entry?.stream || "log");
          const text = truncateText(String(entry?.line || "").trim(), 220);
          if (!text) {
            continue;
          }
          logger.append(`#${runId} ${stream}: ${text}`);
        }
      }
    });

    applyRunResult(run);
  } catch (err) {
    logger.append(`omdxe-error: run #${runId} watcher failed: ${err.message}`);
  } finally {
    activeRunWatchers.delete(runId);
  }
}

function applyRunResult(run) {
  const runId = run?.id ?? "?";
  if (run.status !== "ok") {
    const reason = run.error || `run ended with status ${run.status || "unknown"}`;
    logger.append(`omdxe-error: #${runId} ${reason}`);
    return;
  }

  const result = ramCanvas.applyAssistantMessage(run.final_message || "");
  if (result.updated) {
    logger.append(`omdxe: run #${runId} updated RAM canvas.`);
  } else {
    const fallback = result.finalMessage || "(no final assistant message)";
    logger.append(`omdxe: #${runId} ${truncateText(fallback, 340)}`);
  }

  if (run.thread_id) {
    logger.append(`omdxe: run #${runId} complete on thread ${run.thread_id}`);
  } else {
    logger.append(`omdxe: run #${runId} complete.`);
  }
}

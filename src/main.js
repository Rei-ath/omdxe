import { clearOmdxeCacheNow } from "./omdxe/cache.js";
import { startCodexRun, watchCodexRun, checkBridgeHealth } from "./omdxe/codex-bridge.js";
import {
  OMDXE_CACHE_VERSION,
  OMDXE_CACHE_VERSION_KEY,
  OMDXE_SESSION_ID,
  RAM_DOC_KEY,
  RUN_TIMEOUT_SECONDS
} from "./omdxe/constants.js";
import { getDockDom, installKeyboardDock } from "./omdxe/dom.js";
import { createDockLogger } from "./omdxe/logger.js";
import { createRamCanvas } from "./omdxe/ram-canvas.js";
import { truncateText } from "./omdxe/util.js";

const dom = getDockDom();
const logger = createDockLogger(dom.codexLog);
const ramCanvas = createRamCanvas(dom.ramFrame);
const activeRunWatchers = new Set();
const INIT_INTRO_MESSAGE = "omdxe: init complete. black-blue surface active. chat or use `om ...`.";
let omSessionId = buildSessionId(OMDXE_SESSION_ID);
let ramStateEpoch = 0;
let syncDockLayout = null;
let isDockCollapsed = false;
let syncTimerA = 0;
let syncTimerB = 0;
let lastRefreshActivateTs = 0;
let pendingRunStarts = 0;
let suppressToplineToggleUntilTs = 0;
let dockExpandedHeightPx = 0;
const activationTsByElement = new WeakMap();

syncDockLayout = installKeyboardDock({ dockEl: dom.dock, inputEl: dom.dockInput });
setDockCollapsed(false, false);
initializeDockExpansion();
resetBootStateLocalOnly();
ramCanvas.resetToDefault({ clearPersisted: true });
logger.clear();
logger.append("system: clean boot complete.");
logger.append(`system: fresh om session=${omSessionId}`);

const bridgeReady = await checkBridgeHealth();
if (bridgeReady) {
  logger.append("system: omdxe bridge ready.");
} else {
  logger.append("system: omdxe bridge not reachable. Start python3 dev_server.py.");
}
logger.append("system: om context active. Plain text chats; `om ...` runs RAM edit mode.");
emitInitIntro();
focusDockInputDefault(90);
updateProcessingState();

window.addEventListener("pageshow", () => {
  logger.clear();
  dom.dockInput.value = "";
  emitInitIntro();
  focusDockInputDefault(0);
});

dom.dockForm.addEventListener("submit", onDockSubmit);
dom.dockInput.addEventListener("focus", () => {
  scheduleDockLayoutSync();
});
dom.dockInput.addEventListener("blur", scheduleDockLayoutSync);

installToplineDrag();
installToplineToggle();
installRefreshButton();
bindUniversalActivate(dom.ramResetConfirm, async () => {
  closeRamResetDialog();
  await resetRamToDefaultFully();
  focusDockInputDefault(0);
});
bindUniversalActivate(dom.ramResetExit, () => {
  closeRamResetDialog();
  logger.append("system: RAM reset canceled.");
  focusDockInputDefault(0);
});
dom.ramResetDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  closeRamResetDialog();
  logger.append("system: RAM reset canceled.");
  focusDockInputDefault(0);
});

async function onDockSubmit(event) {
  event.preventDefault();

  const inputText = dom.dockInput.value.trim();
  if (!inputText) {
    return;
  }

  if (isHardResetCommand(inputText)) {
    dom.dockInput.value = "";
    logger.append(`you: ${inputText}`);
    dom.dockSend.disabled = true;
    try {
      await hardResetNow();
    } finally {
      dom.dockSend.disabled = false;
      dom.dockInput.focus();
    }
    return;
  }

  if (isClearCacheCommand(inputText)) {
    dom.dockInput.value = "";
    logger.append(`you: ${inputText}`);
    dom.dockSend.disabled = true;
    try {
      await resetRamToDefaultFully();
    } finally {
      dom.dockSend.disabled = false;
      dom.dockInput.focus();
    }
    return;
  }

  if (isSessionResetCommand(inputText)) {
    dom.dockInput.value = "";
    resetSessionsNow();
    dom.dockInput.focus();
    return;
  }

  logger.append(`you: ${inputText}`);
  const parsed = parseOmCommand(inputText);
  const isOmCommand = parsed.isCommand;
  if (isOmCommand && !parsed.command) {
    logger.append("omdxe: add a command after `om`.");
    dom.dockInput.focus();
    return;
  }

  const isEditMode = isOmCommand;
  const sessionId = omSessionId;
  const commandPrefix = "om";
  const resumeLast = true;
  const message = isOmCommand
    ? ramCanvas.buildEditPrompt(parsed.command)
    : inputText;

  dom.dockSend.disabled = true;
  pendingRunStarts += 1;
  updateProcessingState();

  try {
    const payload = await startCodexRun(message, {
      resumeLast,
      sessionId,
      timeoutS: RUN_TIMEOUT_SECONDS,
      commandPrefix
    });

    const runId = Number(payload.run_id);
    if (!Number.isFinite(runId)) {
      throw new Error("invalid run id returned from bridge");
    }

    dom.dockInput.value = "";
    logger.append(`om: #${runId} started (${sessionId})`);
    void watchRunCompletion(runId, ramStateEpoch, isEditMode);
  } catch (err) {
    logger.append(`om-error: ${err.message}`);
  } finally {
    pendingRunStarts = Math.max(0, pendingRunStarts - 1);
    updateProcessingState();
    dom.dockSend.disabled = false;
    dom.dockInput.focus();
  }
}

async function watchRunCompletion(runId, runEpoch, isEditMode) {
  if (activeRunWatchers.has(runId)) {
    return;
  }
  activeRunWatchers.add(runId);
  updateProcessingState();
  const streamState = { text: "" };

  try {
    const run = await watchCodexRun(runId, {
      onLines(lines) {
        if (isEditMode) {
          for (const entry of lines) {
            const stream = String(entry?.stream || "log");
            const text = truncateText(String(entry?.line || "").trim(), 220);
            if (!text) {
              continue;
            }
            logger.append(`#${runId} ${stream}: ${text}`);
          }
          return;
        }

        const nextText = collectStreamAssistantText(lines, streamState.text);
        if (!nextText || nextText === streamState.text) {
          return;
        }

        streamState.text = nextText;
        ramCanvas.renderResponseStream(nextText, { done: false });
      },
      onProgress(runProgress) {
        if (isEditMode) {
          return;
        }

        const nextText = extractAssistantText(runProgress);
        if (!nextText || nextText === streamState.text) {
          return;
        }

        streamState.text = nextText;
        ramCanvas.renderResponseStream(nextText, { done: false });
      }
    });

    applyRunResult(run, runEpoch, isEditMode);
  } catch (err) {
    logger.append(`om-error: run #${runId} watcher failed: ${err.message}`);
  } finally {
    activeRunWatchers.delete(runId);
    updateProcessingState();
  }
}

function applyRunResult(run, runEpoch, isEditMode) {
  const runId = run?.id ?? "?";
  if (runEpoch !== ramStateEpoch) {
    logger.append(`system: ignored stale run #${runId} after reset.`);
    return;
  }

  if (run.status !== "ok") {
    const reason = run.error || `run ended with status ${run.status || "unknown"}`;
    logger.append(`om-error: #${runId} ${reason}`);
    return;
  }

  if (!isEditMode) {
    const reply = extractAssistantText(run);
    logger.append(`om: ${reply || "(no assistant reply)"}`);
    ramCanvas.renderResponseStream(reply || "(no assistant reply)", { done: true });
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

function extractAssistantText(run) {
  const finalMessage = String(run?.final_message || "").trim();
  if (finalMessage) {
    return truncateText(finalMessage, 1800);
  }

  const messages = Array.isArray(run?.messages) ? run.messages : [];
  if (messages.length > 0) {
    return truncateText(String(messages[messages.length - 1] || "").trim(), 1800);
  }

  return "";
}

function emitInitIntro() {
  logger.append(INIT_INTRO_MESSAGE);
  ramCanvas.renderResponseStream(INIT_INTRO_MESSAGE, { done: true });
}

function collectStreamAssistantText(lines, currentText = "") {
  let text = String(currentText || "");

  for (const entry of lines) {
    const raw = String(entry?.line || "").trim();
    if (!raw || raw[0] !== "{") {
      continue;
    }

    let event = null;
    try {
      event = JSON.parse(raw);
    } catch {
      continue;
    }

    const type = String(event?.type || "");

    if (type === "item.completed") {
      const item = event?.item || {};
      if (item?.type === "agent_message") {
        const full = String(item?.text || "").trim();
        if (full) {
          text = full;
        }
      }
      continue;
    }

    if (type === "response.output_text.delta") {
      const delta = String(
        event?.delta ??
        event?.text_delta ??
        event?.output_text_delta ??
        ""
      );
      if (delta) {
        text += delta;
      }
      continue;
    }

    if (type === "item.delta") {
      const item = event?.item || {};
      if (item?.type === "agent_message") {
        const delta = String(
          item?.delta ??
          item?.text_delta ??
          item?.text ??
          item?.content?.[0]?.text ??
          ""
        );
        if (delta) {
          text += delta;
        }
      }
      continue;
    }

    if (type === "agent.message.delta" || type === "message.delta") {
      const delta = String(event?.delta ?? event?.text ?? "");
      if (delta) {
        text += delta;
      }
    }
  }

  return truncateText(text.trim(), 1800);
}

function isSessionResetCommand(value) {
  const text = String(value || "").trim();
  if (!text) {
    return false;
  }
  return /^(?:om\s+)?reset\s+sessions?$/i.test(text);
}

function isClearCacheCommand(value) {
  const text = String(value || "").trim();
  if (!text) {
    return false;
  }
  return /^(?:om\s+)?clear\s+caches?$/i.test(text);
}

function isHardResetCommand(value) {
  const text = String(value || "").trim();
  if (!text) {
    return false;
  }
  return /^(?:om\s+)?hard\s+reset$/i.test(text);
}

function resetSessionsNow() {
  omSessionId = buildSessionId(OMDXE_SESSION_ID);
  ramStateEpoch += 1;
  activeRunWatchers.clear();
  pendingRunStarts = 0;
  updateProcessingState();
  logger.append(`system: session reset. om=${omSessionId}`);
}

function buildSessionId(base) {
  const stamp = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 0x100000)
    .toString(36)
    .padStart(4, "0");
  return `${base}-${stamp}-${rand}`;
}

function resetBootStateLocalOnly() {
  const local = getStorageSafe("localStorage");
  const session = getStorageSafe("sessionStorage");
  clearStorageByPrefixSafe(local);
  clearStorageByPrefixSafe(session);
  try {
    local?.removeItem(RAM_DOC_KEY);
  } catch {
    // Ignore storage errors.
  }
  try {
    local?.setItem(OMDXE_CACHE_VERSION_KEY, OMDXE_CACHE_VERSION);
  } catch {
    // Ignore storage errors.
  }
}

function clearStorageByPrefixSafe(storage) {
  if (!storage) {
    return;
  }
  try {
    const keys = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key) {
        continue;
      }
      if (key.startsWith("omdxe:") || key.startsWith("codex:")) {
        keys.push(key);
      }
    }
    for (const key of keys) {
      storage.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}

function getStorageSafe(kind) {
  try {
    return window[kind] || null;
  } catch {
    return null;
  }
}

async function hardResetNow() {
  logger.append("system: hard reset started...");
  await resetRamToDefaultFully();
  resetSessionsNow();
  logger.append("system: hard reset done. reloading...");

  const url = new URL(window.location.href);
  url.searchParams.set("hard-reset", Date.now().toString(36));
  setTimeout(() => {
    window.location.replace(url.toString());
  }, 80);
}

function installRefreshButton() {
  dom.ramRefresh.addEventListener("click", () => {
    const now = performance.now();
    if (now - lastRefreshActivateTs < 260) {
      return;
    }
    lastRefreshActivateTs = now;
    void hardResetNow();
  });

  dom.ramRefresh.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
      return;
    }
    event.preventDefault();
    dom.ramRefresh.click();
  });
}

function updateProcessingState() {
  const processing = pendingRunStarts > 0 || activeRunWatchers.size > 0;
  dom.dockProcessing.classList.toggle("is-active", processing);
  dom.dockSend.classList.toggle("is-processing", processing);
  dom.dockForm.setAttribute("aria-busy", processing ? "true" : "false");
}

function parseOmCommand(value) {
  const text = String(value || "").trim();
  if (!text) {
    return { isCommand: false, command: "" };
  }

  const match = text.match(/^om(?:\s+([\s\S]*))?$/i);
  if (!match) {
    return { isCommand: false, command: "" };
  }

  return {
    isCommand: true,
    command: String(match[1] || "").trim()
  };
}

function promptRamReset() {
  const fallbackConfirm = () => {
    const approved = window.confirm("Reset RAM state to default?");
    if (!approved) {
      logger.append("system: RAM reset canceled.");
      return;
    }
    void resetRamToDefaultFully().then(() => focusDockInputDefault(0));
  };

  const supportsModal = typeof dom.ramResetDialog.showModal === "function";
  if (!supportsModal) {
    fallbackConfirm();
    return;
  }

  if (!dom.ramResetDialog.open) {
    try {
      dom.ramResetDialog.showModal();
    } catch {
      fallbackConfirm();
      return;
    }
  }
  dom.ramResetConfirm.focus();
}

function bindUniversalActivate(element, callback) {
  const handler = (event) => {
    if (!isUniversalActivateEvent(event)) {
      return;
    }

    const target = event.currentTarget || element;
    if (isDuplicateActivation(target)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    void callback();
  };

  element.addEventListener("click", handler);
  element.addEventListener("pointerup", handler);
  element.addEventListener("touchend", handler, { passive: false });
  element.addEventListener("keydown", handler);
}

function isUniversalActivateEvent(event) {
  if (!event) {
    return false;
  }

  if (event.type === "click" || event.type === "touchend") {
    return true;
  }

  if (event.type === "pointerup") {
    return event.isPrimary !== false && (event.button === undefined || event.button === 0);
  }

  if (event.type === "keydown") {
    return event.key === "Enter" || event.key === " " || event.key === "Spacebar";
  }

  return false;
}

function isDuplicateActivation(target) {
  const now = performance.now();
  const lastTs = activationTsByElement.get(target) || 0;
  if (now - lastTs < 220) {
    return true;
  }
  activationTsByElement.set(target, now);
  return false;
}

function initializeDockExpansion() {
  const measured = Math.max(0, Math.round(dom.dockInner.getBoundingClientRect().height));
  const bounds = getDockHeightBounds();
  dockExpandedHeightPx = Math.max(bounds.collapsed + 120, measured || bounds.expanded);
  document.documentElement.style.setProperty("--dock-expanded-height", `${dockExpandedHeightPx}px`);
}

function getDockHeightBounds() {
  const innerStyle = getComputedStyle(dom.dockInner);
  const padTop = Number.parseFloat(innerStyle.paddingTop) || 0;
  const padBottom = Number.parseFloat(innerStyle.paddingBottom) || 0;
  const rowHeight = Math.max(1, Math.round(dom.dockForm.getBoundingClientRect().height));
  const toplineHeight = Math.max(1, Math.round(dom.dockTopline.getBoundingClientRect().height));

  const collapsed = Math.max(56, Math.round(rowHeight + toplineHeight + padTop + padBottom));
  const expandedMax = Math.max(collapsed + 110, Math.round(window.innerHeight * 0.62));
  const expandedBase = dockExpandedHeightPx || Math.max(collapsed + 150, Math.round(window.innerHeight * 0.46));
  const expanded = clampNumber(Math.round(expandedBase), collapsed + 90, expandedMax);
  return { collapsed, expanded };
}

function clampNumber(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function installToplineDrag() {
  let dragging = false;
  let moved = false;
  let pointerId = null;
  let startY = 0;
  let startHeight = 0;

  const finish = (event, canceled = false) => {
    if (!dragging) {
      return;
    }

    if (pointerId !== null && dom.dockTopline.hasPointerCapture(pointerId)) {
      dom.dockTopline.releasePointerCapture(pointerId);
    }

    dragging = false;
    pointerId = null;
    dom.dock.classList.remove("is-dragging");

    const bounds = getDockHeightBounds();
    const height = Math.max(0, Number.parseFloat(dom.dockInner.style.height) || startHeight);
    dom.dockInner.style.height = "";

    if (moved && !canceled) {
      suppressToplineToggleUntilTs = performance.now() + 280;
      const midpoint = (bounds.collapsed + bounds.expanded) * 0.5;
      const nextCollapsed = height <= midpoint;

      if (!nextCollapsed) {
        dockExpandedHeightPx = clampNumber(height, bounds.collapsed + 90, bounds.expanded);
        document.documentElement.style.setProperty("--dock-expanded-height", `${Math.round(dockExpandedHeightPx)}px`);
      }

      const keepInputFocus = isKeyboardVisible() || document.activeElement === dom.dockInput;
      setDockCollapsed(nextCollapsed, keepInputFocus);
      return;
    }

    scheduleDockLayoutSync();
  };

  dom.dockTopline.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) {
      return;
    }

    const bounds = getDockHeightBounds();
    dragging = true;
    moved = false;
    pointerId = event.pointerId;
    startY = event.clientY;
    startHeight = Math.max(1, Math.round(dom.dockInner.getBoundingClientRect().height));
    startHeight = clampNumber(startHeight, bounds.collapsed, bounds.expanded);

    dom.dock.classList.add("is-dragging");
    dom.dockTopline.setPointerCapture(pointerId);
    dom.dockInner.style.height = `${startHeight}px`;
    event.preventDefault();
  });

  dom.dockTopline.addEventListener("pointermove", (event) => {
    if (!dragging || event.pointerId !== pointerId) {
      return;
    }

    const deltaY = startY - event.clientY;
    if (Math.abs(deltaY) > 7) {
      moved = true;
    }

    const bounds = getDockHeightBounds();
    const nextHeight = clampNumber(startHeight + deltaY, bounds.collapsed, bounds.expanded);
    dom.dockInner.style.height = `${Math.round(nextHeight)}px`;
    scheduleDockLayoutSync();
    event.preventDefault();
  });

  dom.dockTopline.addEventListener("pointerup", (event) => {
    if (event.pointerId !== pointerId) {
      return;
    }
    finish(event, false);
  });

  dom.dockTopline.addEventListener("pointercancel", (event) => {
    if (event.pointerId !== pointerId) {
      return;
    }
    finish(event, true);
  });
}

function installToplineToggle() {
  const onActivate = (event) => {
    if (performance.now() < suppressToplineToggleUntilTs) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const keepInputFocus = isKeyboardVisible() || document.activeElement === dom.dockInput;
    setDockCollapsed(!isDockCollapsed, keepInputFocus);
  };

  dom.dockTopline.addEventListener("click", onActivate);
  dom.dockTopline.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
      return;
    }
    onActivate(event);
  });
}

function closeRamResetDialog() {
  if (dom.ramResetDialog.open) {
    dom.ramResetDialog.close();
  }
}

async function resetRamToDefaultFully() {
  dom.ramResetConfirm.disabled = true;
  dom.ramResetExit.disabled = true;
  ramStateEpoch += 1;
  activeRunWatchers.clear();
  pendingRunStarts = 0;
  updateProcessingState();

  try {
    ramCanvas.resetToDefault({ clearPersisted: true });
    logger.clear();
    logger.append("system: resetting RAM state...");

    await clearOmdxeCacheNow({
      keepRamDocument: false,
      scope: "all",
      clearIndexedDb: true
    });
    ramCanvas.resetToDefault({ clearPersisted: true });
    dom.dockInput.value = "";
    logger.clear();
    logger.append("system: RAM cache cleared and default state restored.");
  } catch (err) {
    logger.append(`omdxe-error: reset failed: ${err.message}`);
  } finally {
    dom.ramResetConfirm.disabled = false;
    dom.ramResetExit.disabled = false;
    updateProcessingState();
  }
}

function focusDockInputDefault(delayMs = 0) {
  setTimeout(() => {
    try {
      dom.dockInput.focus({ preventScroll: true });
    } catch {
      dom.dockInput.focus();
    }
    scheduleDockLayoutSync();
  }, delayMs);
}

function setDockCollapsed(collapsed, keepInputFocus = false) {
  const nextCollapsed = Boolean(collapsed);
  const previousCollapsed = isDockCollapsed;
  const currentHeight = Math.max(0, Math.round(dom.dockInner.getBoundingClientRect().height));
  const bounds = getDockHeightBounds();

  if (!previousCollapsed && nextCollapsed) {
    dockExpandedHeightPx = clampNumber(currentHeight || bounds.expanded, bounds.collapsed + 90, bounds.expanded);
    document.documentElement.style.setProperty("--dock-expanded-height", `${Math.round(dockExpandedHeightPx)}px`);
  }

  if (!nextCollapsed) {
    dockExpandedHeightPx = clampNumber(
      dockExpandedHeightPx || currentHeight || bounds.expanded,
      bounds.collapsed + 90,
      Math.max(bounds.expanded, bounds.collapsed + 90)
    );
    document.documentElement.style.setProperty("--dock-expanded-height", `${Math.round(dockExpandedHeightPx)}px`);
  }

  isDockCollapsed = nextCollapsed;
  dom.dock.classList.toggle("is-collapsed", isDockCollapsed);
  dom.dock.classList.remove("is-dragging");
  dom.dockInner.style.height = "";

  if (isDockCollapsed) {
    dom.dockTopline.setAttribute("title", "Expand tab");
    dom.dockTopline.setAttribute("aria-label", "Expand tab");
    dom.dockTopline.setAttribute("aria-expanded", "false");
  } else {
    dom.dockTopline.setAttribute("title", "Collapse tab");
    dom.dockTopline.setAttribute("aria-label", "Collapse tab");
    dom.dockTopline.setAttribute("aria-expanded", "true");
  }

  dom.dockTopline.blur();
  if (keepInputFocus) {
    setTimeout(() => {
      dom.dockInput.focus();
      scheduleDockLayoutSync();
    }, 0);
  }

  scheduleDockLayoutSync();
}

function isKeyboardVisible() {
  const value = getComputedStyle(document.documentElement).getPropertyValue("--keyboard-offset").trim();
  const px = Number.parseFloat(value.replace("px", ""));
  return Number.isFinite(px) && px > 0;
}

function scheduleDockLayoutSync() {
  if (typeof syncDockLayout !== "function") {
    return;
  }

  if (syncTimerA) {
    clearTimeout(syncTimerA);
    syncTimerA = 0;
  }
  if (syncTimerB) {
    clearTimeout(syncTimerB);
    syncTimerB = 0;
  }

  syncDockLayout();
  requestAnimationFrame(() => syncDockLayout());
  syncTimerA = setTimeout(() => {
    syncDockLayout();
    syncTimerA = 0;
  }, 120);
  syncTimerB = setTimeout(() => {
    syncDockLayout();
    syncTimerB = 0;
  }, 260);
}

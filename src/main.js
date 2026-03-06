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
const INIT_INTRO_MESSAGE = "omdxe: init complete. psi chat active. hold Ψ to switch Ω edit mode.";
const SEND_MODE_CHAT = "chat";
const SEND_MODE_OM = "om";
const SEND_MODE_HOLD_MS = 460;
const OMDXE_SESSION_STORAGE_KEY = "omdxe:session:id:v1";
const OMDXE_CHAT_MEMORY_KEY = "omdxe:conversation:memory:v1";
let omSessionId = loadOrCreateSessionId(OMDXE_SESSION_ID);
let chatMemory = loadChatMemory();
let ramStateEpoch = 0;
let syncDockLayout = null;
let isDockCollapsed = false;
let syncTimerA = 0;
let syncTimerB = 0;
let lastRefreshActivateTs = 0;
let pendingRunStarts = 0;
let suppressToplineToggleUntilTs = 0;
let dockExpandedHeightPx = 0;
let bridgeReady = false;
let bridgeModel = "";
let bridgeReasoning = "";
let isDockHidden = true;
let sendMode = SEND_MODE_CHAT;
let suppressSubmitUntilTs = 0;
let sendModeHoldTimer = 0;
let processingIndicatorRenderer = null;
const activationTsByElement = new WeakMap();

syncDockLayout = installKeyboardDock({ dockEl: dom.dock, dockTabEl: dom.dockTab, inputEl: dom.dockInput });
setDockCollapsed(true, false);
initializeDockExpansion();
setDockHidden(true);
if (isHardResetBoot()) {
  resetBootStateLocalOnly();
  omSessionId = buildSessionId(OMDXE_SESSION_ID);
  persistSessionId(omSessionId);
  chatMemory = createEmptyChatMemory();
  clearHardResetBootParam();
}
ramCanvas.resetToDefault({ clearPersisted: true });
logger.clear();
logger.append("system: clean boot complete.");
logger.append(`system: active om session=${omSessionId}`);
logger.append("system: checking omdxe bridge...");
logger.append("system: Ψ chat mode active. Hold send to switch Ω mode.");
updateSendModeUi();
installProcessingIndicatorRenderer();
updateSessionStatus("bridge checking");
emitInitIntro();
if (!isDockHidden) {
  focusDockInputDefault(90);
}
updateProcessingState();

window.addEventListener("pageshow", () => {
  logger.clear();
  dom.dockInput.value = "";
  updateSendModeUi();
  updateSessionStatus(bridgeReady ? "bridge ready" : "bridge offline");
  emitInitIntro();
  if (!isDockHidden) {
    focusDockInputDefault(0);
  }
});
window.addEventListener("resize", () => updateSessionStatus(), { passive: true });

dom.dockForm.addEventListener("submit", onDockSubmit);
dom.dockInput.addEventListener("focus", () => {
  scheduleDockLayoutSync();
});
dom.dockInput.addEventListener("blur", scheduleDockLayoutSync);

installToplineDrag();
installToplineToggle();
installRefreshButton();
installSendModeToggle();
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
installDockRevealZone();
void refreshBridgeHealthStatus();

async function onDockSubmit(event) {
  event.preventDefault();
  if (performance.now() < suppressSubmitUntilTs) {
    return;
  }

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
  const isExplicitOmCommand = parsed.isCommand;
  const isEditMode = sendMode === SEND_MODE_OM || isExplicitOmCommand;
  const editRequest = isExplicitOmCommand ? parsed.command : inputText;
  if (isEditMode && !editRequest) {
    logger.append("omdxe: add text to run in Ω mode.");
    dom.dockInput.focus();
    return;
  }

  const sessionId = omSessionId;
  const commandPrefix = "om";
  const resumeLast = true;
  const runtimeContext = buildRuntimeContextBlock();
  const conversationContext = buildConversationContextBlock(14000);
  const message = isEditMode
    ? ramCanvas.buildEditPrompt(
      `${editRequest}\n\nRuntime context:\n${runtimeContext}\n\nConversation context:\n${conversationContext}`
    )
    : buildChatMessageWithContext(inputText, runtimeContext, conversationContext);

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
    if (!isEditMode) {
      appendConversationTurn("user", inputText);
    }
    updateSessionStatus(`run #${runId} active`);
    void watchRunCompletion(runId, ramStateEpoch, isEditMode);
  } catch (err) {
    logger.append(`om-error: ${err.message}`);
    updateSessionStatus("run failed");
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
        setSurfaceResponseText(nextText);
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
        setSurfaceResponseText(nextText);
      }
    });

    applyRunResult(run, runEpoch, isEditMode);
  } catch (err) {
    logger.append(`om-error: run #${runId} watcher failed: ${err.message}`);
  } finally {
    activeRunWatchers.delete(runId);
    updateProcessingState();
    updateSessionStatus("idle");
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
    const replyRaw = extractAssistantText(run) || "(no assistant reply)";
    const domWrite = applyDomJsBlocksFromResponse(replyRaw);
    const reply = domWrite.text || "(no assistant reply)";
    logger.append(`om: ${reply}`);
    if (domWrite.applied > 0) {
      logger.append(`system: applied ${domWrite.applied} dom write block(s).`);
    }
    if (domWrite.errors > 0) {
      logger.append(`system: ${domWrite.errors} dom write block(s) failed.`);
    }
    appendConversationTurn("assistant", reply);
    setSurfaceResponseText(reply);
    updateSessionStatus("conversation");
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
    return finalMessage;
  }

  const messages = Array.isArray(run?.messages) ? run.messages : [];
  if (messages.length > 0) {
    return String(messages[messages.length - 1] || "").trim();
  }

  return "";
}

function emitInitIntro() {
  logger.append(INIT_INTRO_MESSAGE);
  setSurfaceResponseText(INIT_INTRO_MESSAGE);
}

function buildChatMessageWithContext(userText, runtimeContext, conversationContext) {
  const text = String(userText || "").trim();
  return [
    "You are in the omdxe browser runtime.",
    "Keep session continuity with the active thread.",
    "Use runtime + conversation context for continuity.",
    "You have direct DOM write access via fenced block:",
    "<omdxe-dom-js target=\"host\">",
    "document.querySelector('#dock-input').placeholder = '...';",
    "</omdxe-dom-js>",
    "Use target=\"frame\" to edit the iframe DOM. Return explanation text outside the block.",
    "",
    runtimeContext,
    "",
    conversationContext,
    "",
    `User: ${text}`
  ].join("\n");
}

function buildRuntimeContextBlock() {
  const nowIso = new Date().toISOString();
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown";
  const language = navigator.language || "unknown";
  const viewport = `${Math.max(1, Math.round(window.innerWidth))}x${Math.max(1, Math.round(window.innerHeight))}`;
  const url = window.location.href;
  const platform = navigator.platform || "unknown";
  const ua = navigator.userAgent || "unknown";

  return [
    "[omdxe-runtime]",
    `session_id=${omSessionId}`,
    `timestamp=${nowIso}`,
    `timezone=${timezone}`,
    `language=${language}`,
    `viewport=${viewport}`,
    `platform=${platform}`,
    `url=${url}`,
    `user_agent=${ua}`,
    "[/omdxe-runtime]"
  ].join("\n");
}

function buildConversationContextBlock(maxChars = 14000) {
  const turns = Array.isArray(chatMemory?.turns) ? chatMemory.turns : [];
  if (turns.length === 0) {
    return "[conversation]\n(empty)\n[/conversation]";
  }

  const all = turns.map((entry) => {
    const role = String(entry?.role || "user");
    const text = String(entry?.text || "").trim();
    return `${role}: ${text}`;
  });

  const cap = Number.isFinite(maxChars) ? Math.max(1200, Math.floor(maxChars)) : 14000;
  const kept = [];
  let total = 0;
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const line = all[i];
    const cost = line.length + 1;
    if (kept.length > 0 && total + cost > cap) {
      break;
    }
    kept.push(line);
    total += cost;
  }
  kept.reverse();

  if (kept.length < all.length) {
    kept.unshift(`system: earlier turns omitted (${all.length - kept.length})`);
  }

  return ["[conversation]", ...kept, "[/conversation]"].join("\n");
}

function buildDomContextBlock() {
  const hostHtml = String(document.documentElement?.outerHTML || "");
  const frameHtml = String(ramCanvas.getCurrentHtml?.() || "");
  const activeEl = describeElement(document.activeElement);

  return [
    "[dom-context]",
    `active_element=${activeEl}`,
    `dock_collapsed=${isDockCollapsed ? "true" : "false"}`,
    `processing=${pendingRunStarts > 0 || activeRunWatchers.size > 0 ? "true" : "false"}`,
    "host_dom_html:",
    "```html",
    hostHtml,
    "```",
    "frame_dom_html:",
    "```html",
    frameHtml,
    "```",
    "[/dom-context]"
  ].join("\n");
}

function describeElement(node) {
  if (!node || typeof node !== "object") {
    return "none";
  }
  const tag = String(node.tagName || "").toLowerCase();
  const id = String(node.id || "").trim();
  const cls = String(node.className || "").trim();
  return `${tag}${id ? `#${id}` : ""}${cls ? `.${cls.replace(/\s+/g, ".")}` : ""}`;
}

function applyDomJsBlocksFromResponse(text) {
  const source = String(text || "");
  const parsed = extractDomJsBlocks(source);
  let applied = 0;
  let errors = 0;

  for (const block of parsed.blocks) {
    const ok = executeDomJsBlock(block);
    if (ok) {
      applied += 1;
    } else {
      errors += 1;
    }
  }

  const clean = parsed.text.trim();
  const fallback = applied > 0 && !clean
    ? "DOM updated."
    : clean;
  return {
    text: fallback || source.trim(),
    applied,
    errors
  };
}

function extractDomJsBlocks(text) {
  const source = String(text || "");
  const blocks = [];
  const pattern = /<omdxe-dom-js(?:\s+target="(host|frame)")?\s*>([\s\S]*?)<\/omdxe-dom-js>/gi;
  const stripped = source.replace(pattern, (_, target, code) => {
    blocks.push({
      target: String(target || "host").toLowerCase() === "frame" ? "frame" : "host",
      code: String(code || "").trim()
    });
    return "\n";
  });
  return { blocks, text: stripped };
}

function executeDomJsBlock(block) {
  const code = String(block?.code || "").trim();
  if (!code) {
    return false;
  }

  const frameWindow = dom.ramFrame?.contentWindow || null;
  const frameDocument = frameWindow?.document || null;
  const wantsFrame = String(block?.target || "host") === "frame";
  const targetWindow = wantsFrame && frameWindow ? frameWindow : window;
  const targetDocument = wantsFrame && frameDocument ? frameDocument : document;

  try {
    const run = new Function(
      "document",
      "window",
      "frameWindow",
      "frameDocument",
      "hostDocument",
      "hostWindow",
      "dom",
      "ramCanvas",
      "logger",
      `"use strict";\n${code}`
    );
    run(
      targetDocument,
      targetWindow,
      frameWindow,
      frameDocument,
      document,
      window,
      dom,
      ramCanvas,
      logger
    );
    return true;
  } catch (err) {
    logger.append(`omdxe-dom-error: ${err.message}`);
    return false;
  }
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

  return text.trim();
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
  persistSessionId(omSessionId);
  chatMemory = createEmptyChatMemory();
  persistChatMemory();
  ramStateEpoch += 1;
  activeRunWatchers.clear();
  pendingRunStarts = 0;
  updateProcessingState();
  logger.append(`system: session reset. om=${omSessionId}`);
  updateSessionStatus("session reset");
}

function buildSessionId(base) {
  const stamp = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 0x100000)
    .toString(36)
    .padStart(4, "0");
  return `${base}-${stamp}-${rand}`;
}

function loadOrCreateSessionId(base) {
  const saved = getStoredSessionId();
  if (saved) {
    return saved;
  }
  const created = buildSessionId(base);
  persistSessionId(created);
  return created;
}

function getStoredSessionId() {
  const local = getStorageSafe("localStorage");
  if (!local) {
    return "";
  }
  try {
    const value = String(local.getItem(OMDXE_SESSION_STORAGE_KEY) || "").trim();
    return value || "";
  } catch {
    return "";
  }
}

function persistSessionId(value) {
  const id = String(value || "").trim();
  if (!id) {
    return;
  }
  const local = getStorageSafe("localStorage");
  if (!local) {
    return;
  }
  try {
    local.setItem(OMDXE_SESSION_STORAGE_KEY, id);
  } catch {
    // Ignore storage errors.
  }
}

function createEmptyChatMemory() {
  return { turns: [] };
}

function loadChatMemory() {
  const local = getStorageSafe("localStorage");
  if (!local) {
    return createEmptyChatMemory();
  }

  try {
    const raw = local.getItem(OMDXE_CHAT_MEMORY_KEY);
    if (!raw) {
      return createEmptyChatMemory();
    }

    const parsed = JSON.parse(raw);
    const turns = Array.isArray(parsed?.turns) ? parsed.turns : [];
    return {
      turns: turns
        .map((entry) => ({
          role: String(entry?.role || "user"),
          text: String(entry?.text || "")
        }))
        .filter((entry) => entry.text.trim())
    };
  } catch {
    return createEmptyChatMemory();
  }
}

function persistChatMemory() {
  const local = getStorageSafe("localStorage");
  if (!local) {
    return;
  }

  try {
    local.setItem(OMDXE_CHAT_MEMORY_KEY, JSON.stringify(chatMemory));
  } catch {
    // Ignore storage errors.
  }
}

function appendConversationTurn(role, text) {
  const message = String(text || "").trim();
  if (!message) {
    return;
  }

  if (!chatMemory || !Array.isArray(chatMemory.turns)) {
    chatMemory = createEmptyChatMemory();
  }

  chatMemory.turns.push({
    role: String(role || "user"),
    text: message
  });
  persistChatMemory();
}

function isHardResetBoot() {
  try {
    const url = new URL(window.location.href);
    return url.searchParams.has("hard-reset");
  } catch {
    return false;
  }
}

function clearHardResetBootParam() {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("hard-reset")) {
      return;
    }
    url.searchParams.delete("hard-reset");
    const next = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState({}, "", next);
  } catch {
    // Ignore URL/history errors.
  }
}

function updateSessionStatus(state = "") {
  const env = `${Math.round(window.innerWidth)}x${Math.round(window.innerHeight)} ${Intl.DateTimeFormat().resolvedOptions().timeZone || "tz?"}`;
  const turnCount = Array.isArray(chatMemory?.turns) ? chatMemory.turns.length : 0;
  const modeGlyph = sendMode === SEND_MODE_OM ? "Ω" : "Ψ";
  const modelLabel = bridgeModel
    ? (bridgeReasoning ? `${bridgeModel}/${bridgeReasoning}` : bridgeModel)
    : "model?";
  if (dom.dockSessionMeta) {
    dom.dockSessionMeta.textContent = `session: ${omSessionId} | turns: ${turnCount} | model: ${modelLabel}`;
  }
  if (dom.dockSessionBuzz) {
    const mode = state ? String(state) : "ready";
    dom.dockSessionBuzz.textContent = `${mode} | mode: ${modeGlyph} | env: ${env}`;
  }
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

function updateSendModeUi() {
  const isOmMode = sendMode === SEND_MODE_OM;
  dom.dockSend.textContent = isOmMode ? "Ω" : "Ψ";
  dom.dockSend.setAttribute(
    "title",
    isOmMode
      ? "Send in Ω edit mode (hold to switch Ψ chat)"
      : "Send in Ψ chat mode (hold to switch Ω edit)"
  );
  dom.dockSend.setAttribute(
    "aria-label",
    isOmMode
      ? "Send in ohm edit mode. Hold to switch to psi chat."
      : "Send in psi chat mode. Hold to switch to ohm edit."
  );
  dom.dockSend.classList.toggle("is-om-mode", isOmMode);
  dom.dockInput.placeholder = isOmMode
    ? "Ω mode: describe what to edit..."
    : "Talk here... hold Ψ to switch Ω";
}

function setSendMode(nextMode, options = {}) {
  const value = String(nextMode || "").toLowerCase() === SEND_MODE_OM
    ? SEND_MODE_OM
    : SEND_MODE_CHAT;
  if (sendMode === value) {
    return;
  }

  sendMode = value;
  updateSendModeUi();
  updateProcessingState();
  updateSessionStatus();
  if (options?.silent !== true) {
    logger.append(sendMode === SEND_MODE_OM ? "system: Ω mode enabled." : "system: Ψ mode enabled.");
  }
}

function installSendModeToggle() {
  const button = dom.dockSend;
  if (!button) {
    return;
  }

  const clearHold = () => {
    if (sendModeHoldTimer) {
      clearTimeout(sendModeHoldTimer);
      sendModeHoldTimer = 0;
    }
  };

  const beginHold = () => {
    clearHold();
    sendModeHoldTimer = setTimeout(() => {
      sendModeHoldTimer = 0;
      setSendMode(sendMode === SEND_MODE_OM ? SEND_MODE_CHAT : SEND_MODE_OM);
      suppressSubmitUntilTs = performance.now() + 540;
    }, SEND_MODE_HOLD_MS);
  };

  if ("PointerEvent" in window) {
    button.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) {
        return;
      }
      beginHold();
    });
    button.addEventListener("pointerup", clearHold);
    button.addEventListener("pointercancel", clearHold);
    button.addEventListener("pointerleave", clearHold);
  } else {
    button.addEventListener("touchstart", beginHold, { passive: true });
    button.addEventListener("touchend", clearHold, { passive: true });
    button.addEventListener("touchcancel", clearHold, { passive: true });
    button.addEventListener("mousedown", (event) => {
      if (event.button !== 0) {
        return;
      }
      beginHold();
    });
    button.addEventListener("mouseup", clearHold);
    button.addEventListener("mouseleave", clearHold);
  }

  button.addEventListener("blur", clearHold);
  button.addEventListener("contextmenu", (event) => {
    if (performance.now() < suppressSubmitUntilTs + 160) {
      event.preventDefault();
    }
  });
  button.addEventListener("click", (event) => {
    if (performance.now() < suppressSubmitUntilTs) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
}

function installProcessingIndicatorRenderer() {
  if (processingIndicatorRenderer) {
    return;
  }

  const hosts = [dom.dockProcessing, dom.ramResponseWave].filter(Boolean);
  if (hosts.length === 0) {
    processingIndicatorRenderer = null;
    return;
  }

  const ns = "http://www.w3.org/2000/svg";
  const entries = [];
  for (const host of hosts) {
    const svg = document.createElementNS(ns, "svg");
    const pathA = document.createElementNS(ns, "path");
    const pathB = document.createElementNS(ns, "path");
    svg.setAttribute("viewBox", "0 0 100 24");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    pathA.setAttribute("stroke-width", "1.8");
    pathB.setAttribute("stroke-width", "1.15");
    svg.appendChild(pathA);
    svg.appendChild(pathB);
    host.textContent = "";
    host.appendChild(svg);
    entries.push({ host, pathA, pathB });
  }

  let rafId = 0;
  let lastTs = performance.now();
  let phase = 0;
  let isActive = false;
  let mode = SEND_MODE_CHAT;

  const setPathWave = (entry) => {
    const isOmMode = mode === SEND_MODE_OM;
    const amp = isActive ? (isOmMode ? 6.4 : 5.4) : (isOmMode ? 3.6 : 3.1);
    const strokeA = isOmMode ? "rgba(255, 200, 118, 0.95)" : "rgba(132, 227, 255, 0.96)";
    const strokeB = isOmMode ? "rgba(255, 174, 94, 0.52)" : "rgba(92, 196, 255, 0.48)";
    const dA = [];
    const dB = [];
    const points = 40;

    for (let i = 0; i <= points; i += 1) {
      const x = (i / points) * 100;
      const u = i / points;
      let yA = 12;
      let yB = 12;

      if (isOmMode) {
        const a = (u * 2 - 1) * 1.16 + phase * 0.56;
        const t = Math.tan(a);
        const clipped = Math.max(-1.6, Math.min(1.6, t));
        yA = 12 + clipped * amp * 0.48;
        yB = 12 + Math.sin((u * Math.PI * 2.2) + phase * 0.42) * amp * 0.24;
      } else {
        const s1 = Math.sin((u * Math.PI * 2.4) + phase);
        const s2 = Math.sin((u * Math.PI * 4.8) + phase * 1.32);
        yA = 12 + (s1 * 0.84 + s2 * 0.16) * amp;
        yB = 12 + Math.sin((u * Math.PI * 2.4) + phase + 1.32) * amp * 0.58;
      }

      dA.push(`${i === 0 ? "M" : "L"} ${x.toFixed(2)} ${yA.toFixed(2)}`);
      dB.push(`${i === 0 ? "M" : "L"} ${x.toFixed(2)} ${yB.toFixed(2)}`);
    }

    entry.pathA.setAttribute("stroke", strokeA);
    entry.pathB.setAttribute("stroke", strokeB);
    entry.pathA.setAttribute("d", dA.join(" "));
    entry.pathB.setAttribute("d", dB.join(" "));
  };

  const frame = (ts) => {
    const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
    lastTs = ts;
    const speed = mode === SEND_MODE_OM
      ? (isActive ? 3.0 : 1.0)
      : (isActive ? 2.25 : 0.74);
    phase += dt * speed;

    for (const entry of entries) {
      setPathWave(entry);
    }

    rafId = requestAnimationFrame(frame);
  };

  const setState = (processing, nextMode) => {
    isActive = Boolean(processing);
    mode = nextMode === SEND_MODE_OM ? SEND_MODE_OM : SEND_MODE_CHAT;
    for (const entry of entries) {
      entry.host.classList.toggle("is-om-mode", mode === SEND_MODE_OM);
      entry.host.classList.toggle("is-active", isActive);
    }
  };

  rafId = requestAnimationFrame(frame);

  processingIndicatorRenderer = {
    setState
  };
}

function updateProcessingState() {
  const processing = pendingRunStarts > 0 || activeRunWatchers.size > 0;
  const isOmMode = sendMode === SEND_MODE_OM;
  if (dom.dockProcessing) {
    dom.dockProcessing.classList.toggle("is-om-mode", isOmMode);
    dom.dockProcessing.classList.toggle("is-active", processing);
  }
  if (dom.ramResponseWave) {
    dom.ramResponseWave.classList.toggle("is-om-mode", isOmMode);
    dom.ramResponseWave.classList.toggle("is-active", processing);
  }
  dom.dockSend.classList.toggle("is-processing", processing);
  dom.dockForm.setAttribute("aria-busy", processing ? "true" : "false");
  if (processingIndicatorRenderer) {
    processingIndicatorRenderer.setState(processing, isOmMode ? SEND_MODE_OM : SEND_MODE_CHAT);
    return;
  }
  if (dom.dockProcessing) {
    dom.dockProcessing.textContent = "";
  }
}

function setDockHidden(hidden) {
  isDockHidden = Boolean(hidden);
  if (dom.dockTab) {
    dom.dockTab.classList.toggle("is-hidden", isDockHidden);
  }
  document.body.classList.toggle("dock-hidden", isDockHidden);

  if (isDockHidden) {
    document.documentElement.style.setProperty("--dock-height", "0px");
  }

  scheduleDockLayoutSync();
}

function installDockRevealZone() {
  const zone = dom.dockRevealZone;
  if (!zone) {
    return;
  }

  let activePointerId = null;
  let startY = 0;
  let revealed = false;
  let mouseDown = false;
  const revealThreshold = 24;

  const reset = () => {
    activePointerId = null;
    startY = 0;
    revealed = false;
    mouseDown = false;
  };

  const revealDock = () => {
    if (!isDockHidden) {
      return;
    }
    revealed = true;
    setDockHidden(false);
    setDockCollapsed(true, true);
    focusDockInputDefault(0);
  };

  const begin = (y) => {
    if (!isDockHidden) {
      return false;
    }
    startY = Number(y) || 0;
    revealed = false;
    return true;
  };

  const track = (y) => {
    if (!isDockHidden || revealed) {
      return;
    }
    const rise = startY - (Number(y) || 0);
    if (rise >= revealThreshold) {
      revealDock();
    }
  };

  if ("PointerEvent" in window) {
    zone.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) {
        return;
      }
      if (!begin(event.clientY)) {
        return;
      }
      activePointerId = event.pointerId;
      try {
        zone.setPointerCapture(activePointerId);
      } catch {
        // Ignore capture errors.
      }
      event.preventDefault();
    });

    zone.addEventListener("pointermove", (event) => {
      if (activePointerId === null || event.pointerId !== activePointerId) {
        return;
      }
      track(event.clientY);
      event.preventDefault();
    });

    zone.addEventListener("pointerup", (event) => {
      if (activePointerId !== null && event.pointerId === activePointerId) {
        try {
          zone.releasePointerCapture(activePointerId);
        } catch {
          // Ignore capture errors.
        }
        reset();
      }
    });

    zone.addEventListener("pointercancel", (event) => {
      if (activePointerId !== null && event.pointerId === activePointerId) {
        reset();
      }
    });
  } else {
    zone.addEventListener("touchstart", (event) => {
      const touch = event.touches && event.touches[0];
      if (!touch) {
        return;
      }
      if (!begin(touch.clientY)) {
        return;
      }
      event.preventDefault();
    }, { passive: false });

    zone.addEventListener("touchmove", (event) => {
      if (!isDockHidden || revealed) {
        return;
      }
      const touch = event.touches && event.touches[0];
      if (!touch) {
        return;
      }
      track(touch.clientY);
      event.preventDefault();
    }, { passive: false });

    zone.addEventListener("touchend", () => reset(), { passive: true });
    zone.addEventListener("touchcancel", () => reset(), { passive: true });

    zone.addEventListener("mousedown", (event) => {
      if (event.button !== 0) {
        return;
      }
      if (!begin(event.clientY)) {
        return;
      }
      mouseDown = true;
      event.preventDefault();
    });

    window.addEventListener("mousemove", (event) => {
      if (!mouseDown) {
        return;
      }
      track(event.clientY);
    });

    window.addEventListener("mouseup", () => {
      if (mouseDown) {
        reset();
      }
    });
  }

  zone.addEventListener("click", () => {
    if (isDockHidden) {
      revealDock();
    }
  });

  // Keyboard escape hatch for browsers where edge gestures are intercepted.
  window.addEventListener("keydown", (event) => {
    if (!isDockHidden) {
      return;
    }
    if (event.key === "Enter" || event.key === "/") {
      revealDock();
    }
  });
}

function setSurfaceResponseText(text) {
  const strip = dom.ramResponseStrip;
  const output = dom.ramResponseText;
  if (!strip || !output) {
    return;
  }

  const value = String(text || "").replace(/\r\n?/g, "\n");
  const trimmed = value.trim();
  if (!trimmed) {
    output.textContent = "";
    strip.classList.remove("is-active");
    return;
  }

  output.textContent = value;
  strip.classList.add("is-active");
  output.scrollTop = output.scrollHeight;
}

async function refreshBridgeHealthStatus() {
  const health = await checkBridgeHealth();
  bridgeReady = Boolean(health?.ok);
  bridgeModel = bridgeReady ? String(health?.model || "").trim() : "";
  bridgeReasoning = bridgeReady ? String(health?.reasoning_effort || "").trim() : "";
  if (bridgeReady) {
    logger.append("system: omdxe bridge ready.");
  } else {
    logger.append("system: omdxe bridge not reachable. Start python3 dev_server.py.");
  }
  updateSessionStatus(bridgeReady ? "bridge ready" : "bridge offline");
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
    setSurfaceResponseText("system: resetting RAM state...");

    await clearOmdxeCacheNow({
      keepRamDocument: false,
      scope: "all",
      clearIndexedDb: true
    });
    ramCanvas.resetToDefault({ clearPersisted: true });
    dom.dockInput.value = "";
    logger.clear();
    logger.append("system: RAM cache cleared and default state restored.");
    setSurfaceResponseText("system: RAM cache cleared and default state restored.");
  } catch (err) {
    logger.append(`omdxe-error: reset failed: ${err.message}`);
    setSurfaceResponseText(`omdxe-error: reset failed: ${err.message}`);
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

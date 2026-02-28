const dom = {
  ramFrame: document.getElementById("ram-frame"),
  ramStatus: document.getElementById("ram-status"),
  ramRefresh: document.getElementById("ram-refresh"),
  codexStatus: document.getElementById("codex-status"),
  codexLog: document.getElementById("codex-log"),
  dockForm: document.getElementById("dock-form"),
  dockInput: document.getElementById("dock-input"),
  dockSend: document.getElementById("dock-send")
};

const OMDXE_CACHE_VERSION_KEY = "omdxe:context-cache:version";
const OMDXE_CACHE_VERSION = "5";
const OMDXE_SESSION_ID = "shivy-omdxe";
const RAM_DOC_KEY = "omdxe:browser-ram:index-html:v2";

let ramHtml = "";

installKeyboardDock();
await clearOmdxeCacheIfNeeded();
clearDockTransientUi();
initRamCanvas();
await refreshCodexBridgeStatus();

window.addEventListener("pageshow", () => {
  clearDockTransientUi();
});

if (dom.dockForm) {
  dom.dockForm.addEventListener("submit", onDockSubmit);
}

if (dom.dockInput) {
  dom.dockInput.addEventListener("focus", () => {
    setTimeout(() => {
      dom.dockInput.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, 90);
  });
}

if (dom.ramRefresh) {
  dom.ramRefresh.addEventListener("click", () => {
    refreshOutTab();
  });
}

async function onDockSubmit(event) {
  event.preventDefault();

  const userMessage = dom.dockInput?.value.trim();
  if (!userMessage) {
    return;
  }

  appendCodexLine(`you: ${userMessage}`);

  if (dom.dockSend) {
    dom.dockSend.disabled = true;
  }
  if (dom.dockInput) {
    dom.dockInput.disabled = true;
  }
  if (dom.codexStatus) {
    dom.codexStatus.textContent = "Sending to omdxe...";
  }

  const message = buildRamEditPrompt(userMessage);

  try {
    const response = await fetch("/api/codex/send", {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        message,
        resume_last: true,
        session_id: OMDXE_SESSION_ID,
        timeout_s: 240
      })
    });

    const payload = await response.json();

    if (!response.ok || !payload.ok) {
      const err = payload.error || payload.final_message || `HTTP ${response.status}`;
      appendCodexLine(`omdxe-error: ${err}`);
      if (dom.codexStatus) {
        dom.codexStatus.textContent = "omdxe bridge returned an error.";
      }
      if (Array.isArray(payload.logs) && payload.logs.length > 0) {
        appendCodexLine(`log: ${payload.logs[payload.logs.length - 1]}`);
      }
      setRamStatus("RAM unchanged. omdxe request failed.");
      return;
    }

    const answer = payload.final_message || "";
    const nextRam = extractRamHtml(answer);

    if (nextRam) {
      ramHtml = normalizeRamDocument(nextRam);
      persistRamCanvas();
      renderRamCanvas();
      appendCodexLine("omdxe: RAM canvas updated.");
      setRamStatus(`RAM updated ${new Date().toLocaleTimeString()}.`);
    } else {
      const fallback = answer || "(no final assistant message)";
      appendCodexLine(`omdxe: ${truncateText(fallback, 340)}`);
      setRamStatus("No <ram-html> block returned. RAM unchanged.");
    }

    if (dom.codexStatus) {
      dom.codexStatus.textContent = payload.thread_id
        ? `Attached to thread ${payload.thread_id}`
        : "omdxe response received.";
    }

    if (dom.dockInput) {
      dom.dockInput.value = "";
    }
  } catch (err) {
    appendCodexLine(`omdxe-error: ${err.message}`);
    if (dom.codexStatus) {
      dom.codexStatus.textContent = "omdxe bridge unavailable. Start dev_server.py.";
    }
    setRamStatus("RAM unchanged. omdxe bridge unavailable.");
  } finally {
    if (dom.dockSend) {
      dom.dockSend.disabled = false;
    }
    if (dom.dockInput) {
      dom.dockInput.disabled = false;
      dom.dockInput.focus();
    }
  }
}

function initRamCanvas() {
  const cached = loadRamCanvas();
  ramHtml = cached || buildDefaultRamDocument();
  renderRamCanvas();
  setRamStatus(cached ? "RAM restored (persistent)." : "RAM initialized in browser memory.");
}

function refreshOutTab() {
  // Repaint only the iframe from persisted RAM without touching input/log state.
  const persisted = loadRamCanvas();
  if (persisted) {
    ramHtml = persisted;
  }
  renderRamCanvas();
  appendCodexLine("system: out-tab refreshed.");
  setRamStatus("Out-tab refreshed from persistent RAM.");
}

function loadRamCanvas() {
  try {
    const raw = localStorage.getItem(RAM_DOC_KEY);
    if (!raw) {
      return "";
    }

    return normalizeRamDocument(raw);
  } catch {
    return "";
  }
}

function persistRamCanvas() {
  try {
    localStorage.setItem(RAM_DOC_KEY, ramHtml);
  } catch {
    // No-op when storage is unavailable.
  }
}

function renderRamCanvas() {
  if (!dom.ramFrame) {
    return;
  }

  dom.ramFrame.srcdoc = ramHtml;
}

function setRamStatus(text) {
  if (dom.ramStatus) {
    dom.ramStatus.textContent = text;
  }
}

function buildRamEditPrompt(userMessage) {
  return [
    "You are editing a live browser RAM HTML document rendered in an iframe.",
    "Return only one block in this exact format:",
    "<ram-html>",
    "<!doctype html>...full html document...",
    "</ram-html>",
    "Rules:",
    "- Return a full standalone HTML document.",
    "- Keep scripts/styles self-contained.",
    "- Only change what the user asked.",
    "- Keep any canvas behavior visible after update.",
    "",
    `User request: ${userMessage}`,
    "",
    "Current RAM HTML:",
    "```html",
    ramHtml,
    "```"
  ].join("\n");
}

function extractRamHtml(text) {
  const source = String(text || "").trim();
  if (!source) {
    return "";
  }

  const tagMatch = source.match(/<ram-html>([\s\S]*?)<\/ram-html>/i);
  if (tagMatch && tagMatch[1]) {
    return tagMatch[1].trim();
  }

  const htmlFenceMatch = source.match(/```html\s*([\s\S]*?)```/i);
  if (htmlFenceMatch && htmlFenceMatch[1]) {
    return htmlFenceMatch[1].trim();
  }

  if (source.startsWith("<!doctype html") || source.includes("<html")) {
    return source;
  }

  return "";
}

function normalizeRamDocument(text) {
  let value = String(text || "").trim();
  if (!value) {
    return buildDefaultRamDocument();
  }

  if (!/<html[\s>]/i.test(value)) {
    value = [
      "<!doctype html>",
      "<html lang=\"en\">",
      "<head>",
      "  <meta charset=\"utf-8\" />",
      "  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />",
      "  <title>RAM Canvas</title>",
      "</head>",
      "<body>",
      value,
      "</body>",
      "</html>"
    ].join("\n");
  }

  if (!/^<!doctype html>/i.test(value)) {
    value = `<!doctype html>\n${value}`;
  }

  return value;
}

function buildDefaultRamDocument() {
  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "  <meta charset=\"utf-8\" />",
    "  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />",
    "  <title>RAM Canvas</title>",
    "  <style>",
    "    html, body { margin: 0; height: 100%; background: #0b0d10; overflow: hidden; }",
    "    canvas { width: 100%; height: 100%; display: block; }",
    "  </style>",
    "</head>",
    "<body>",
    "  <canvas id=\"stage\"></canvas>",
    "  <script>",
    "    const canvas = document.getElementById('stage');",
    "    const ctx = canvas.getContext('2d');",
    "    function fit() {",
    "      const dpr = Math.max(1, window.devicePixelRatio || 1);",
    "      canvas.width = Math.floor(window.innerWidth * dpr);",
    "      canvas.height = Math.floor(window.innerHeight * dpr);",
    "      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);",
    "    }",
    "    window.addEventListener('resize', fit);",
    "    fit();",
    "    let t = 0;",
    "    function draw() {",
    "      t += 1;",
    "      const w = window.innerWidth;",
    "      const h = window.innerHeight;",
    "      ctx.fillStyle = '#0b0d10';",
    "      ctx.fillRect(0, 0, w, h);",
    "      const x = w * 0.5 + Math.cos(t * 0.02) * Math.min(w, h) * 0.2;",
    "      const y = h * 0.5 + Math.sin(t * 0.017) * Math.min(w, h) * 0.2;",
    "      ctx.beginPath();",
    "      ctx.arc(x, y, Math.min(w, h) * 0.08, 0, Math.PI * 2);",
    "      ctx.fillStyle = '#4dd3ff';",
    "      ctx.fill();",
    "      ctx.fillStyle = '#d9f6ff';",
    "      ctx.font = '16px sans-serif';",
    "      ctx.fillText('Browser RAM Canvas (editable by omdxe)', 20, 34);",
    "      requestAnimationFrame(draw);",
    "    }",
    "    draw();",
    "  <\/script>",
    "</body>",
    "</html>"
  ].join("\n");
}

async function refreshCodexBridgeStatus() {
  try {
    const response = await fetch("/api/health", { cache: "no-store" });
    const payload = await response.json();

    if (response.ok && payload.ok) {
      if (dom.codexStatus) {
        dom.codexStatus.textContent = "omdxe bridge ready.";
      }
      return;
    }

    if (dom.codexStatus) {
      dom.codexStatus.textContent = "omdxe bridge endpoint is not ready.";
    }
    if (dom.codexLog) {
      dom.codexLog.textContent = "Start: python3 dev_server.py";
    }
  } catch {
    if (dom.codexStatus) {
      dom.codexStatus.textContent = "omdxe bridge not reachable.";
    }
    if (dom.codexLog) {
      dom.codexLog.textContent = "Start: python3 dev_server.py";
    }
  }
}

function appendCodexLine(line) {
  if (!dom.codexLog) {
    return;
  }

  const lines = dom.codexLog.textContent ? dom.codexLog.textContent.split("\n") : [];
  lines.push(String(line));
  dom.codexLog.textContent = lines.slice(-120).join("\n");
  dom.codexLog.scrollTop = dom.codexLog.scrollHeight;
}

function clearDockTransientUi() {
  if (dom.codexLog) {
    dom.codexLog.textContent = "";
  }

  if (dom.dockInput) {
    dom.dockInput.value = "";
  }
}

function truncateText(text, maxLen) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  if (value.length <= maxLen) {
    return value;
  }

  return `${value.slice(0, maxLen - 3)}...`;
}

async function clearOmdxeCacheIfNeeded() {
  try {
    const currentVersion = localStorage.getItem(OMDXE_CACHE_VERSION_KEY);
    if (currentVersion === OMDXE_CACHE_VERSION) {
      return;
    }

    clearStorageByPrefix(localStorage, ["omdxe:browser-ram:"]);
    clearStorageByPrefix(sessionStorage);
    await clearBrowserCacheStorage();
    localStorage.setItem(OMDXE_CACHE_VERSION_KEY, OMDXE_CACHE_VERSION);
  } catch {
    // No-op when storage is unavailable.
  }
}

function clearStorageByPrefix(storage, keepPrefixes = []) {
  const keys = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key) {
      continue;
    }

    if (keepPrefixes.some((prefix) => key.startsWith(prefix))) {
      continue;
    }

    if (key.startsWith("omdxe:") || key.startsWith("codex:")) {
      keys.push(key);
    }
  }

  for (const key of keys) {
    storage.removeItem(key);
  }
}

async function clearBrowserCacheStorage() {
  if (!("caches" in window)) {
    return;
  }

  try {
    const names = await caches.keys();
    await Promise.all(names.map((name) => caches.delete(name)));
  } catch {
    // Ignore cache storage errors.
  }
}

function installKeyboardDock() {
  const vv = window.visualViewport;
  if (!vv) {
    return;
  }

  const apply = () => {
    const offset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    document.documentElement.style.setProperty("--keyboard-offset", `${Math.round(offset)}px`);
  };

  vv.addEventListener("resize", apply);
  vv.addEventListener("scroll", apply);
  window.addEventListener("orientationchange", () => setTimeout(apply, 120));
  apply();
}

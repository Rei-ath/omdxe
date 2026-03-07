import { RAM_DOC_KEY } from "./constants.js";

export function createRamCanvas(frameEl) {
  let ramHtml = "";
  let previewHtml = "";

  function init() {
    const cached = loadRamCanvas();
    previewHtml = "";
    ramHtml = cached || buildDefaultRamDocument();
    render();
    return { restored: Boolean(cached) };
  }

  function refresh() {
    const persisted = loadRamCanvas();
    previewHtml = "";
    if (persisted) {
      ramHtml = persisted;
    }
    render();
  }

  function resetToDefault(options = {}) {
    const clearPersisted = options?.clearPersisted === true;
    previewHtml = "";
    ramHtml = buildDefaultRamDocument();
    if (clearPersisted) {
      try {
        localStorage.removeItem(RAM_DOC_KEY);
      } catch {
        // No-op when storage is unavailable.
      }
    }
    persistRamCanvas();
    render();
  }

  function buildEditPrompt(userMessage) {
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

  function applyAssistantMessage(text) {
    const answer = String(text || "");
    const nextRam = extractRamHtml(answer);
    if (!nextRam) {
      return {
        updated: false,
        finalMessage: answer || ""
      };
    }

    previewHtml = "";
    ramHtml = normalizeRamDocument(nextRam);
    persistRamCanvas();
    render();
    return {
      updated: true,
      finalMessage: answer || ""
    };
  }

  function renderResponseText(text) {
    const content = String(text || "").trim();
    if (!content) {
      return;
    }

    postOverlayPayload({
      type: "omdxe:overlay-text",
      text: content.slice(0, 1600)
    });
  }

  function renderResponseStream(text, options = {}) {
    const value = String(text || "").replace(/\r\n?/g, "\n");
    const done = options?.done === true;
    if (!value.trim() && !done) {
      return;
    }

    postOverlayPayload({
      type: "omdxe:overlay-stream",
      text: value.slice(0, 2200),
      done
    });
  }

  function postOverlayPayload(payload) {
    const post = () => {
      try {
        const target = frameEl?.contentWindow;
        if (!target) {
          return false;
        }
        target.postMessage(payload, "*");
        return true;
      } catch {
        return false;
      }
    };

    if (!post()) {
      setTimeout(post, 140);
    }
  }

  function render() {
    frameEl.srcdoc = previewHtml || ramHtml;
  }

  function getCurrentHtml() {
    return String(ramHtml || "");
  }

  function previewAssistantMessage(text) {
    const answer = String(text || "");
    const nextRam = extractRamHtml(answer);
    if (!nextRam) {
      return false;
    }

    const normalized = normalizeRamDocument(nextRam);
    if (previewHtml === normalized) {
      return true;
    }

    previewHtml = normalized;
    render();
    return true;
  }

  function clearPreview() {
    if (!previewHtml) {
      return;
    }
    previewHtml = "";
    render();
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

  return {
    init,
    refresh,
    resetToDefault,
    buildEditPrompt,
    applyAssistantMessage,
    previewAssistantMessage,
    clearPreview,
    renderResponseText,
    renderResponseStream,
    getCurrentHtml
  };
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
    "    html, body {",
    "      margin: 0;",
    "      height: 100%;",
    "      overflow: hidden;",
    "      background: #000;",
    "    }",
    "    canvas {",
    "      width: 100%;",
    "      height: 100%;",
    "      display: block;",
    "      touch-action: none;",
    "      user-select: none;",
    "      -webkit-user-select: none;",
    "      -webkit-tap-highlight-color: transparent;",
    "      image-rendering: auto;",
    "      cursor: crosshair;",
    "    }",
    "  </style>",
    "</head>",
    "<body>",
    "  <canvas id=\"stage\"></canvas>",
    "  <script>",
    "    const canvas = document.getElementById('stage');",
    "    const ctx = canvas.getContext('2d', { alpha: true, desynchronized: true });",
    "    if (!ctx) {",
    "      throw new Error('2d context unavailable');",
    "    }",
    "",
    "    const MAX_SURGES = 22;",
    "    const MOVE_TRIGGER = 6;",
    "    const MOVE_STEP = 12;",
    "    const BASE_CELL = 12;",
    "    const DPR_CAP = 1.85;",
    "    const LOW_FPS_MS = 20.5;",
    "    const OVERLAY_LIMIT = 4;",
    "    const OVERLAY_LIFE_MS = 7600;",
    "    const surges = [];",
    "    const overlayQueue = [];",
    "    let overlayStream = null;",
    "    const touches = new Map();",
    "    let w = 1;",
    "    let h = 1;",
    "    let dpr = 1;",
    "    let bgGradient = null;",
    "    let vignetteGradient = null;",
    "    let autoPulseAt = 0;",
    "    let overlayPhase = 0;",
    "    let overlayLineHeight = 22;",
    "    let overlayMaxWidth = 460;",
    "    let overlayMaxChars = 52;",
    "    let lastOverlayPulseAt = 0;",
    "    let frameMs = 16.7;",
    "    let lowPerfFrames = 0;",
    "    let nextAutoSurgeAt = 0;",
    "    let fieldHue = 205;",
    "    let fieldActivity = 0.24;",
    "",
    "    function clamp(value, min, max) {",
    "      return Math.max(min, Math.min(max, value));",
    "    }",
    "",
    "    function hashNoise(x, y, t) {",
    "      const seed = x * 127.1 + y * 311.7 + t * 0.00033;",
    "      const n = Math.sin(seed) * 43758.5453123;",
    "      return n - Math.floor(n);",
    "    }",
    "",
    "    function fit() {",
    "      dpr = clamp(window.devicePixelRatio || 1, 1, DPR_CAP);",
    "      w = Math.max(1, window.innerWidth);",
    "      h = Math.max(1, window.innerHeight);",
    "      canvas.width = Math.max(1, Math.round(w * dpr));",
    "      canvas.height = Math.max(1, Math.round(h * dpr));",
    "      canvas.style.width = w + 'px';",
    "      canvas.style.height = h + 'px';",
    "      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);",
    "      ctx.imageSmoothingEnabled = true;",
    "      ctx.lineCap = 'round';",
    "      ctx.lineJoin = 'round';",
    "",
    "      bgGradient = ctx.createLinearGradient(0, 0, 0, h);",
    "      bgGradient.addColorStop(0, '#000000');",
    "      bgGradient.addColorStop(0.48, '#010713');",
    "      bgGradient.addColorStop(0.72, '#020f21');",
    "      bgGradient.addColorStop(1, '#000000');",
    "",
    "      vignetteGradient = ctx.createRadialGradient(w * 0.5, h * 0.5, Math.max(10, Math.min(w, h) * 0.05), w * 0.5, h * 0.5, Math.max(w, h) * 0.86);",
    "      vignetteGradient.addColorStop(0, 'rgba(70, 135, 255, 0.1)');",
    "      vignetteGradient.addColorStop(0.55, 'rgba(18, 48, 96, 0.06)');",
    "      vignetteGradient.addColorStop(1, 'rgba(0, 0, 0, 0.88)');",
    "      overlayLineHeight = clamp(Math.round(h * 0.033), 18, 34);",
    "      overlayMaxWidth = clamp(Math.round(w * 0.82), 240, 860);",
    "      overlayMaxChars = clamp(Math.floor(overlayMaxWidth / 10.2), 28, 108);",
    "      autoPulseAt = performance.now() + 420;",
    "      nextAutoSurgeAt = performance.now() + 520;",
    "    }",
    "",
    "    function trimSurges() {",
    "      const overflow = surges.length - MAX_SURGES;",
    "      if (overflow > 0) {",
    "        surges.splice(0, overflow);",
    "      }",
    "    }",
    "",
    "    function addSurge(x, y, power = 1, now = performance.now()) {",
    "      surges.push({",
    "        x,",
    "        y,",
    "        born: now,",
    "        life: 760 + clamp(power, 0.28, 1.4) * 420,",
    "        power: clamp(power, 0.28, 1.4)",
    "      });",
    "      trimSurges();",
    "    }",
    "",
    "    function splitOverlayLines(text) {",
    "      const clean = String(text || '').replace(/\\r/g, '\\n').trim();",
    "      if (!clean) {",
    "        return [];",
    "      }",
    "",
    "      const hardLines = clean.split(/\\n+/);",
    "      const lines = [];",
    "      const maxChars = Math.max(24, overlayMaxChars | 0);",
    "      for (let i = 0; i < hardLines.length; i += 1) {",
    "        const segment = hardLines[i].trim();",
    "        if (!segment) {",
    "          continue;",
    "        }",
    "",
    "        const words = segment.split(/\\s+/).filter(Boolean);",
    "        if (words.length === 0) {",
    "          continue;",
    "        }",
    "",
    "        let line = '';",
    "        for (let j = 0; j < words.length; j += 1) {",
    "          const word = words[j];",
    "          if (word.length > maxChars) {",
    "            if (line) {",
    "              lines.push(line);",
    "              line = '';",
    "            }",
    "            for (let k = 0; k < word.length; k += maxChars) {",
    "              lines.push(word.slice(k, k + maxChars));",
    "            }",
    "            continue;",
    "          }",
    "",
    "          const next = line ? line + ' ' + word : word;",
    "          if (next.length > maxChars && line) {",
    "            lines.push(line);",
    "            line = word;",
    "          } else {",
    "            line = next;",
    "          }",
    "        }",
    "",
    "        if (line) {",
    "          lines.push(line);",
    "        }",
    "      }",
    "",
    "      return lines.slice(0, 12);",
    "    }",
    "",
    "    function pushOverlayText(text, now = performance.now()) {",
    "      const lines = splitOverlayLines(text);",
    "      if (!lines.length) {",
    "        return;",
    "      }",
    "",
    "      overlayQueue.push({ lines, born: now, life: OVERLAY_LIFE_MS });",
    "      const overflow = overlayQueue.length - OVERLAY_LIMIT;",
    "      if (overflow > 0) {",
    "        overlayQueue.splice(0, overflow);",
    "      }",
    "",
    "      const pulseX = w * (0.5 + Math.sin(now * 0.0017) * 0.08);",
    "      const pulseY = h * (0.24 + Math.cos(now * 0.0013) * 0.06);",
    "      addSurge(pulseX, pulseY, 0.88, now);",
    "    }",
    "",
    "    function setStreamingOverlay(text, done = false, now = performance.now()) {",
    "      const lines = splitOverlayLines(text);",
    "      if (!lines.length) {",
    "        if (done) {",
    "          overlayStream = null;",
    "        }",
    "        return;",
    "      }",
    "",
    "      const born = overlayStream ? overlayStream.born : now;",
    "      overlayStream = {",
    "        lines,",
    "        born,",
    "        updated: now",
    "      };",
    "",
    "      if (now - lastOverlayPulseAt > 340) {",
    "        lastOverlayPulseAt = now;",
    "        const pulseX = w * (0.5 + Math.sin(now * 0.0018) * 0.045);",
    "        const pulseY = h * (0.2 + Math.cos(now * 0.0014) * 0.03);",
    "        addSurge(pulseX, pulseY, 0.66, now);",
    "      }",
    "",
    "      if (!done) {",
    "        return;",
    "      }",
    "",
    "      overlayQueue.push({ lines: lines.slice(0), born: now, life: OVERLAY_LIFE_MS });",
    "      const overflow = overlayQueue.length - OVERLAY_LIMIT;",
    "      if (overflow > 0) {",
    "        overlayQueue.splice(0, overflow);",
    "      }",
    "      overlayStream = null;",
    "    }",
    "",
    "    function drawOverlayTexts(ts, lowPerf) {",
    "      if (overlayQueue.length === 0 && !overlayStream) {",
    "        return;",
    "      }",
    "",
    "      if (overlayStream && ts - overlayStream.updated > 24000) {",
    "        overlayStream = null;",
    "      }",
    "",
    "      const hue = fieldHue;",
    "      const activity = fieldActivity;",
    "      overlayPhase += 0.012 + activity * 0.019;",
    "      const pulse = Math.sin(ts * 0.0038 + overlayPhase);",
    "",
    "      const alive = [];",
    "      const baseY = Math.max(34, h * 0.12);",
    "      const gap = Math.max(8, Math.round(overlayLineHeight * 0.44));",
    "      let blockY = baseY;",
    "",
    "      const drawLines = (lines, alpha, wobble, seed, strong = false) => {",
    "        for (let j = 0; j < lines.length; j += 1) {",
    "          const line = lines[j];",
    "          const y = blockY + overlayLineHeight * j + wobble;",
    "          const hueShift = strong ? 14 : 8;",
    "          const sat = strong ? 100 : 96;",
    "          const light = strong ? 92 : 90;",
    "          ctx.shadowBlur = lowPerf ? 0 : (strong ? 18 : 14) + activity * 16;",
    "          ctx.shadowColor = 'hsla(' + (hue + 4 + pulse * 8 + j * 1.2).toFixed(1) + ', 100%, 66%, ' + (alpha * 0.5).toFixed(3) + ')';",
    "          ctx.fillStyle = 'hsla(' + (hue + hueShift + seed + j * 1.6 + pulse * 9).toFixed(1) + ', ' + sat + '%, ' + light + '%, ' + alpha.toFixed(3) + ')';",
    "          ctx.fillText(line, w * 0.5, y);",
    "        }",
    "      };",
    "",
    "      ctx.save();",
    "      ctx.globalCompositeOperation = 'screen';",
    "      ctx.textAlign = 'center';",
    "      ctx.textBaseline = 'middle';",
    "      const fontSize = Math.max(14, Math.min(30, overlayLineHeight * 0.8));",
    "      ctx.font = '600 ' + fontSize.toFixed(1) + 'px \"JetBrains Mono\", \"Fira Mono\", ui-monospace, monospace';",
    "",
    "      if (overlayStream && overlayStream.lines.length > 0) {",
    "        const age = ts - overlayStream.born;",
    "        const fadeIn = clamp(age / 180, 0, 1);",
    "        const alpha = clamp((0.72 + activity * 0.26 + pulse * 0.09) * fadeIn, 0.2, 1);",
    "        const wobble = Math.sin(ts * 0.0032 + pulse) * (1.4 + activity * 2.1);",
    "        const blockHeight = overlayStream.lines.length * overlayLineHeight;",
    "        if (blockY + blockHeight <= h - overlayLineHeight * 0.7) {",
    "          drawLines(overlayStream.lines, alpha, wobble, 1.5, true);",
    "          blockY += blockHeight + gap;",
    "        }",
    "      }",
    "",
    "      for (let i = 0; i < overlayQueue.length; i += 1) {",
    "        const item = overlayQueue[i];",
    "        const age = ts - item.born;",
    "        if (age >= item.life) {",
    "          continue;",
    "        }",
    "",
    "        const fadeIn = clamp(age / 220, 0, 1);",
    "        const fadeOut = clamp((item.life - age) / 980, 0, 1);",
    "        const alpha = fadeIn * fadeOut * (0.58 + activity * 0.28);",
    "        const wave = Math.sin(ts * 0.0027 + i * 0.93 + pulse * 0.7);",
    "        const wobble = wave * (1.2 + activity * 1.8);",
    "",
    "        const lines = item.lines;",
    "        const blockHeight = lines.length * overlayLineHeight;",
    "        if (blockY + blockHeight > h - overlayLineHeight * 0.7) {",
    "          break;",
    "        }",
    "",
    "        drawLines(lines, alpha, wobble, i * 1.1);",
    "        alive.push(item);",
    "        blockY += blockHeight + gap;",
    "      }",
    "",
    "      ctx.restore();",
    "",
    "      if (alive.length !== overlayQueue.length) {",
    "        overlayQueue.length = 0;",
    "        for (let i = 0; i < alive.length; i += 1) {",
    "          overlayQueue.push(alive[i]);",
    "        }",
    "      }",
    "    }",
    "",
    "    function toLocal(event) {",
    "      const rect = canvas.getBoundingClientRect();",
    "      return {",
    "        x: event.clientX - rect.left,",
    "        y: event.clientY - rect.top",
    "      };",
    "    }",
    "",
    "    function pointerKey(event, fallback = 0) {",
    "      const id = Number(event && event.pointerId);",
    "      return Number.isFinite(id) ? id : fallback;",
    "    }",
    "",
    "    function onPointerDown(event) {",
    "      const key = pointerKey(event, 0);",
    "      if (typeof canvas.setPointerCapture === 'function' && Number.isFinite(Number(event && event.pointerId))) {",
    "        try {",
    "          canvas.setPointerCapture(event.pointerId);",
    "        } catch (error) {",
    "          // Ignore capture errors.",
    "        }",
    "      }",
    "",
    "      const p = toLocal(event);",
    "      touches.set(key, { x: p.x, y: p.y, lastEmit: performance.now() });",
    "      const intensity = Math.min(0.92, 0.72 + (touches.size - 1) * 0.1);",
    "      addSurge(p.x, p.y, intensity, performance.now());",
    "    }",
    "",
    "    function onPointerMove(event) {",
    "      const key = pointerKey(event, 0);",
    "      if (!touches.has(key)) {",
    "        return;",
    "      }",
    "",
    "      const prev = touches.get(key);",
    "      const p = toLocal(event);",
    "      const dx = p.x - prev.x;",
    "      const dy = p.y - prev.y;",
    "      const distance = Math.hypot(dx, dy);",
    "      const now = performance.now();",
    "",
    "      if (distance < MOVE_TRIGGER && now - prev.lastEmit < 16) {",
    "        return;",
    "      }",
    "",
    "      if (distance >= MOVE_TRIGGER) {",
    "        const steps = Math.min(3, Math.floor(distance / MOVE_STEP));",
    "        for (let i = 1; i <= steps; i += 1) {",
    "          const t = i / (steps + 1);",
    "          const ix = prev.x + dx * t;",
    "          const iy = prev.y + dy * t;",
    "          const trailIntensity = clamp(0.38 + distance / 132, 0.38, 0.72);",
    "          addSurge(ix, iy, trailIntensity, now);",
    "        }",
    "",
    "        const intensity = clamp(0.48 + distance / 108, 0.48, 0.86);",
    "        addSurge(p.x, p.y, intensity, now);",
    "      }",
    "",
    "      prev.x = p.x;",
    "      prev.y = p.y;",
    "      prev.lastEmit = now;",
    "    }",
    "",
    "    function onPointerUp(event) {",
    "      const key = pointerKey(event, 0);",
    "      if (!touches.has(key)) {",
    "        return;",
    "      }",
    "",
    "      const p = toLocal(event);",
    "      addSurge(p.x, p.y, 0.38, performance.now());",
    "      touches.delete(key);",
    "    }",
    "",
    "    function bindInputEvents() {",
    "      if ('PointerEvent' in window) {",
    "        canvas.addEventListener('pointerdown', onPointerDown, { passive: true });",
    "        canvas.addEventListener('pointermove', onPointerMove, { passive: true });",
    "        canvas.addEventListener('pointerup', onPointerUp, { passive: true });",
    "        canvas.addEventListener('pointercancel', onPointerUp, { passive: true });",
    "        canvas.addEventListener('pointerout', (event) => {",
    "          if (event.pressure === 0) {",
    "            onPointerUp(event);",
    "          }",
    "        }, { passive: true });",
    "        return;",
    "      }",
    "",
    "      canvas.addEventListener('touchstart', (event) => {",
    "        const changed = event.changedTouches || [];",
    "        for (let i = 0; i < changed.length; i += 1) {",
    "          const touch = changed[i];",
    "          onPointerDown({ pointerId: touch.identifier, clientX: touch.clientX, clientY: touch.clientY });",
    "        }",
    "        event.preventDefault();",
    "      }, { passive: false });",
    "",
    "      canvas.addEventListener('touchmove', (event) => {",
    "        const changed = event.changedTouches || [];",
    "        for (let i = 0; i < changed.length; i += 1) {",
    "          const touch = changed[i];",
    "          onPointerMove({ pointerId: touch.identifier, clientX: touch.clientX, clientY: touch.clientY });",
    "        }",
    "        event.preventDefault();",
    "      }, { passive: false });",
    "",
    "      canvas.addEventListener('touchend', (event) => {",
    "        const changed = event.changedTouches || [];",
    "        for (let i = 0; i < changed.length; i += 1) {",
    "          const touch = changed[i];",
    "          onPointerUp({ pointerId: touch.identifier, clientX: touch.clientX, clientY: touch.clientY });",
    "        }",
    "      }, { passive: true });",
    "",
    "      canvas.addEventListener('touchcancel', (event) => {",
    "        const changed = event.changedTouches || [];",
    "        for (let i = 0; i < changed.length; i += 1) {",
    "          const touch = changed[i];",
    "          onPointerUp({ pointerId: touch.identifier, clientX: touch.clientX, clientY: touch.clientY });",
    "        }",
    "      }, { passive: true });",
    "",
    "      let mouseActive = false;",
    "      canvas.addEventListener('mousedown', (event) => {",
    "        if (event.button !== 0) {",
    "          return;",
    "        }",
    "        mouseActive = true;",
    "        onPointerDown({ pointerId: -1, clientX: event.clientX, clientY: event.clientY });",
    "      });",
    "",
    "      window.addEventListener('mousemove', (event) => {",
    "        if (!mouseActive) {",
    "          return;",
    "        }",
    "        onPointerMove({ pointerId: -1, clientX: event.clientX, clientY: event.clientY });",
    "      });",
    "",
    "      window.addEventListener('mouseup', (event) => {",
    "        if (!mouseActive) {",
    "          return;",
    "        }",
    "        mouseActive = false;",
    "        onPointerUp({ pointerId: -1, clientX: event.clientX, clientY: event.clientY });",
    "      });",
    "    }",
    "",
    "    bindInputEvents();",
    "",
    "    window.addEventListener('message', (event) => {",
    "      const payload = event.data;",
    "      if (!payload || typeof payload !== 'object') {",
    "        return;",
    "      }",
    "",
    "      if (payload.type === 'omdxe:overlay-text') {",
    "        pushOverlayText(payload.text || '', performance.now());",
    "        return;",
    "      }",
    "",
    "      if (payload.type === 'omdxe:overlay-stream') {",
    "        setStreamingOverlay(payload.text || '', payload.done === true, performance.now());",
    "      }",
    "    });",
    "",
    "    window.addEventListener('resize', fit, { passive: true });",
    "    fit();",
    "    addSurge(w * 0.5, h * 0.5, 1, performance.now());",
    "",
    "    let lastTs = performance.now();",
    "    function draw(ts) {",
    "      const frameDeltaMs = ts - lastTs;",
    "      frameMs = frameMs * 0.9 + frameDeltaMs * 0.1;",
    "      const dt = clamp(frameDeltaMs / 1000, 0.007, 0.026);",
    "      lastTs = ts;",
    "",
    "      if (frameMs > LOW_FPS_MS) {",
    "        lowPerfFrames = Math.min(90, lowPerfFrames + 1);",
    "      } else {",
    "        lowPerfFrames = Math.max(0, lowPerfFrames - 1);",
    "      }",
    "      const lowPerf = lowPerfFrames > 8;",
    "      const ultraLowPerf = lowPerfFrames > 18;",
    "      const cell = ultraLowPerf ? BASE_CELL + 10 : (lowPerf ? BASE_CELL + 6 : BASE_CELL);",
    "",
    "      if (ts >= autoPulseAt && touches.size === 0) {",
    "        const jitterX = (Math.sin(ts * 0.0016) * 0.08 + 0.5) * w;",
    "        const jitterY = (Math.cos(ts * 0.0012) * 0.08 + 0.5) * h;",
    "        addSurge(jitterX, jitterY, 0.52, ts);",
    "        autoPulseAt = ts + 1300;",
    "      }",
    "",
    "      if (ts >= nextAutoSurgeAt && touches.size === 0) {",
    "        nextAutoSurgeAt = ts + 620;",
    "        const x = w * (0.5 + Math.sin(ts * 0.00091) * 0.42);",
    "        const y = h * (0.5 + Math.cos(ts * 0.00111) * 0.38);",
    "        addSurge(x, y, 0.42, ts);",
    "      }",
    "",
    "      const activeSurges = [];",
    "      const maxInfluencers = ultraLowPerf ? 4 : (lowPerf ? 6 : 9);",
    "      let surgeStrength = 0;",
    "      for (let i = surges.length - 1; i >= 0; i -= 1) {",
    "        const s = surges[i];",
    "        const age = (ts - s.born) / s.life;",
    "        if (age >= 1) {",
    "          surges.splice(i, 1);",
    "          continue;",
    "        }",
    "        const fade = 1 - age;",
    "        const reach = (28 + s.power * 125) * (0.45 + fade * 0.62);",
    "        const pulse = fade * (0.74 + Math.sin((1 - age) * 6.2) * 0.28);",
    "        surgeStrength += fade * s.power;",
    "        if (activeSurges.length < maxInfluencers) {",
    "          const reachSq = reach * reach;",
    "          activeSurges.push({",
    "            x: s.x,",
    "            y: s.y,",
    "            reachSq,",
    "            invReachSq: 1 / Math.max(1, reachSq),",
    "            pulse,",
    "            power: s.power",
    "          });",
    "        }",
    "      }",
    "",
    "      fieldActivity = clamp(0.14 + surgeStrength * 0.09, 0.14, 1);",
    "      fieldHue = 198 + Math.sin(ts * 0.00085) * 11 + Math.min(22, surgeStrength * 4.2);",
    "",
    "      ctx.globalCompositeOperation = 'source-over';",
    "      ctx.clearRect(0, 0, w, h);",
    "      ctx.fillStyle = bgGradient;",
    "      ctx.fillRect(0, 0, w, h);",
    "      ctx.fillStyle = vignetteGradient;",
    "      ctx.fillRect(0, 0, w, h);",
    "",
    "      ctx.globalCompositeOperation = 'screen';",
    "      const timeA = ts * 0.0024;",
    "      const timeB = ts * 0.0017;",
    "      const threshold = ultraLowPerf ? 0.34 : (lowPerf ? 0.29 : 0.2);",
    "      const sizeBase = ultraLowPerf ? cell + 0.5 : (lowPerf ? cell + 0.24 : cell - 0.9);",
    "      const sampleStep = ultraLowPerf ? cell * 2 : cell;",
    "      for (let y = 0; y < h + sampleStep; y += sampleStep) {",
    "        const gy = y / cell;",
    "        for (let x = 0; x < w + sampleStep; x += sampleStep) {",
    "          const gx = x / cell;",
    "          const noise = hashNoise(gx, gy, ts);",
    "          const wave = (",
    "            Math.sin(gx * 0.86 + timeA) * 0.46 +",
    "            Math.cos(gy * 1.04 - timeB) * 0.34 +",
    "            Math.sin((gx + gy) * 0.31 - timeA * 0.74) * 0.2 +",
    "            1",
    "          ) * 0.5;",
    "",
    "          let surgeBoost = 0;",
    "          for (let i = 0; i < activeSurges.length; i += 1) {",
    "            const s = activeSurges[i];",
    "            const dx = x - s.x;",
    "            const dy = y - s.y;",
    "            const distSq = dx * dx + dy * dy;",
    "            if (distSq >= s.reachSq) {",
    "              continue;",
    "            }",
    "            const influence = 1 - distSq * s.invReachSq;",
    "            surgeBoost += influence * influence * s.pulse * s.power;",
    "          }",
    "",
    "          const energy = wave * 0.63 + noise * 0.37 + surgeBoost * 0.72;",
    "          const alpha = clamp((energy - 0.36) * 1.28, 0, 1);",
    "          if (alpha < threshold) {",
    "            continue;",
    "          }",
    "",
    "          const hue = fieldHue + wave * 18 + noise * 16 + surgeBoost * 38;",
    "          const sat = 82 + wave * 18;",
    "          const light = 24 + wave * 30 + surgeBoost * 32;",
    "          const size = Math.max(1, sizeBase + surgeBoost * 0.4 + (sampleStep - cell) * 0.65);",
    "          const pixelAlpha = alpha * (0.24 + fieldActivity * 0.48);",
    "          ctx.fillStyle = 'hsla(' + hue.toFixed(1) + ', ' + sat.toFixed(1) + '%, ' + light.toFixed(1) + '%, ' + pixelAlpha.toFixed(3) + ')';",
    "          ctx.fillRect(x, y, size, size);",
    "        }",
    "      }",
    "",
    "",
    "      ctx.globalCompositeOperation = 'source-over';",
    "      drawOverlayTexts(ts, lowPerf);",
    "",
    "      requestAnimationFrame(draw);",
    "    }",
    "",
    "    draw(lastTs);",
    "  <\/script>",
    "</body>",
    "</html>"
  ].join("\n");
}

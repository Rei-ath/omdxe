import { RAM_DOC_KEY } from "./constants.js";

export function createRamCanvas(frameEl) {
  let ramHtml = "";

  function init() {
    const cached = loadRamCanvas();
    ramHtml = cached || buildDefaultRamDocument();
    render();
    return { restored: Boolean(cached) };
  }

  function refresh() {
    const persisted = loadRamCanvas();
    if (persisted) {
      ramHtml = persisted;
    }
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

    ramHtml = normalizeRamDocument(nextRam);
    persistRamCanvas();
    render();
    return {
      updated: true,
      finalMessage: answer || ""
    };
  }

  function render() {
    frameEl.srcdoc = ramHtml;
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
    buildEditPrompt,
    applyAssistantMessage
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

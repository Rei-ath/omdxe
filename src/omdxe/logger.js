import { MAX_LOG_LINES } from "./constants.js";

export function createDockLogger(logEl, options = {}) {
  const maxLines = Number.isFinite(options.maxLines) ? options.maxLines : MAX_LOG_LINES;
  let lines = [];

  function append(line) {
    const text = String(line ?? "").trimEnd();
    if (!text) {
      return;
    }

    lines.push(text);
    if (lines.length > maxLines) {
      lines = lines.slice(-maxLines);
    }

    logEl.textContent = lines.join("\n");
    logEl.scrollTop = logEl.scrollHeight;
  }

  function clear() {
    lines = [];
    logEl.textContent = "";
  }

  return {
    append,
    clear
  };
}

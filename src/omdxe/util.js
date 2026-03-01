export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function truncateText(text, maxLen) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  if (value.length <= maxLen) {
    return value;
  }

  return `${value.slice(0, maxLen - 3)}...`;
}

export function lineKey(entry) {
  const ts = entry?.ts ?? "";
  const stream = entry?.stream ?? "";
  const line = entry?.line ?? "";
  return `${ts}|${stream}|${line}`;
}

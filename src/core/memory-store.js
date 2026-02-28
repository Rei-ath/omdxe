export function createMemoryStore() {
  const kv = new Map();
  const files = new Map();

  return {
    put(key, value) {
      kv.set(key, value);
    },
    get(key) {
      return kv.get(key);
    },
    writeFile(path, content) {
      files.set(normalize(path), String(content));
    },
    readFile(path) {
      return files.get(normalize(path));
    },
    listFiles() {
      return [...files.keys()].sort();
    },
    snapshot() {
      return {
        kvEntries: [...kv.entries()],
        files: [...files.entries()]
      };
    }
  };
}

function normalize(path) {
  return String(path || "").replace(/^\/+/, "").trim();
}

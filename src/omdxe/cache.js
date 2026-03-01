import { OMDXE_CACHE_VERSION, OMDXE_CACHE_VERSION_KEY } from "./constants.js";

export async function clearOmdxeCacheIfNeeded() {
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

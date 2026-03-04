import { OMDXE_CACHE_VERSION, OMDXE_CACHE_VERSION_KEY } from "./constants.js";

export async function clearOmdxeCacheIfNeeded() {
  try {
    const currentVersion = localStorage.getItem(OMDXE_CACHE_VERSION_KEY);
    if (currentVersion === OMDXE_CACHE_VERSION) {
      return;
    }

    await clearOmdxeCacheNow({ keepRamDocument: true });
  } catch {
    // No-op when storage is unavailable.
  }
}

export async function clearOmdxeCacheNow(options = {}) {
  const keepRamDocument = options?.keepRamDocument === true;
  const scope = options?.scope === "all" ? "all" : "omdxe";
  const clearIndexedDb = options?.clearIndexedDb === true;

  if (scope === "all") {
    if (!keepRamDocument) {
      try {
        localStorage.clear();
      } catch {
        // No-op when storage is unavailable.
      }
    } else {
      clearStorageByPrefix(localStorage, ["omdxe:browser-ram:"]);
    }

    try {
      sessionStorage.clear();
    } catch {
      // No-op when storage is unavailable.
    }
  } else {
    clearStorageByPrefix(localStorage, keepRamDocument ? ["omdxe:browser-ram:"] : []);
    clearStorageByPrefix(sessionStorage);
  }

  await clearBrowserCacheStorage();
  await clearServiceWorkerRoutes();
  if (clearIndexedDb) {
    await clearIndexedDbDatabases();
  }

  try {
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

async function clearServiceWorkerRoutes() {
  if (!("serviceWorker" in navigator)) {
    return;
  }

  const controller = navigator.serviceWorker.controller;
  if (!controller) {
    return;
  }

  try {
    const listed = await postServiceWorkerMessage({ type: "tiny:list-routes" });
    const routes = Array.isArray(listed?.routes) ? listed.routes : [];
    await Promise.all(
      routes.map((path) =>
        postServiceWorkerMessage({
          type: "tiny:delete-route",
          path
        })
      )
    );
  } catch {
    // Ignore service worker route cleanup errors.
  }
}

function postServiceWorkerMessage(payload) {
  return new Promise((resolve, reject) => {
    const controller = navigator.serviceWorker.controller;
    if (!controller) {
      resolve(null);
      return;
    }

    const channel = new MessageChannel();
    const timeout = setTimeout(() => {
      reject(new Error("service worker message timeout"));
    }, 1200);

    channel.port1.onmessage = (event) => {
      clearTimeout(timeout);
      resolve(event.data || null);
    };

    try {
      controller.postMessage(payload, [channel.port2]);
    } catch (err) {
      clearTimeout(timeout);
      reject(err);
    }
  });
}

async function clearIndexedDbDatabases() {
  if (!("indexedDB" in window) || typeof indexedDB.databases !== "function") {
    return;
  }

  try {
    const databases = await indexedDB.databases();
    const names = databases
      .map((entry) => String(entry?.name || "").trim())
      .filter((name) => name.length > 0);

    await Promise.all(names.map((name) => deleteIndexedDb(name)));
  } catch {
    // Ignore IndexedDB cleanup errors.
  }
}

function deleteIndexedDb(name) {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

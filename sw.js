const routes = new Map();

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];

  if (!port) {
    return;
  }

  if (data.type === "tiny:set-route") {
    const path = normalizePath(data.path);
    routes.set(path, {
      body: String(data.body ?? ""),
      contentType: String(data.contentType || "text/plain")
    });

    port.postMessage({
      ok: true,
      detail: `Route active: ${path}`,
      routes: [...routes.keys()]
    });
    return;
  }

  if (data.type === "tiny:delete-route") {
    const path = normalizePath(data.path);
    routes.delete(path);

    port.postMessage({
      ok: true,
      detail: `Route removed: ${path}`,
      routes: [...routes.keys()]
    });
    return;
  }

  if (data.type === "tiny:list-routes") {
    port.postMessage({
      ok: true,
      routes: [...routes.keys()]
    });
    return;
  }

  port.postMessage({
    ok: false,
    detail: `Unknown message type: ${String(data.type)}`
  });
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (url.origin !== self.location.origin) {
    return;
  }

  const route = routes.get(url.pathname);
  if (!route) {
    return;
  }

  event.respondWith(
    new Response(route.body, {
      status: 200,
      headers: {
        "content-type": route.contentType,
        "cache-control": "no-store"
      }
    })
  );
});

function normalizePath(raw) {
  let path = String(raw || "").trim();
  if (!path.startsWith("/")) {
    path = `/${path}`;
  }
  return path;
}

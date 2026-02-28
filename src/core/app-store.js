export async function loadCatalog(manifestUrls) {
  const manifests = [];

  for (const manifestUrl of manifestUrls) {
    const response = await fetch(manifestUrl);
    if (!response.ok) {
      throw new Error(`failed to load manifest: ${manifestUrl}`);
    }

    const json = await response.json();
    manifests.push({
      ...json,
      manifestUrl,
      moduleUrl: new URL(json.entry, manifestUrl).href
    });
  }

  return manifests;
}

export function createAppStore({ runtime, capabilities, connectionHost }) {
  const installed = new Map();
  let active = null;

  function listInstalled() {
    return [...installed.values()];
  }

  function isInstalled(id) {
    return installed.has(id);
  }

  async function install(manifest) {
    installed.set(manifest.id, manifest);
    runtime.bus.emit("runtime:event", {
      type: "app:installed",
      name: manifest.id,
      time: Date.now()
    });
    return manifest;
  }

  async function uninstall(id) {
    if (active?.id === id) {
      await unmountActive();
    }

    const manifest = installed.get(id);
    installed.delete(id);
    runtime.bus.emit("runtime:event", {
      type: "app:uninstalled",
      name: id,
      time: Date.now()
    });
    return manifest;
  }

  async function launch(id, mountNode) {
    const manifest = installed.get(id);
    if (!manifest) {
      throw new Error(`app not installed: ${id}`);
    }

    await unmountActive();

    const module = await import(manifest.moduleUrl);
    const mount = module.mount || module.default?.mount || module.default;

    if (typeof mount !== "function") {
      throw new Error(`invalid app module for ${id}`);
    }

    mountNode.innerHTML = "";

    const maybeCleanup = await mount({
      app: manifest,
      runtime,
      capabilities,
      connectionHost,
      mountNode
    });

    const cleanup =
      typeof maybeCleanup === "function"
        ? maybeCleanup
        : typeof maybeCleanup?.unmount === "function"
          ? maybeCleanup.unmount
          : () => {};

    active = { id, cleanup };

    runtime.bus.emit("runtime:event", {
      type: "app:launched",
      name: id,
      time: Date.now()
    });

    return manifest;
  }

  async function unmountActive() {
    if (!active) {
      return;
    }

    try {
      active.cleanup();
    } finally {
      runtime.bus.emit("runtime:event", {
        type: "app:closed",
        name: active.id,
        time: Date.now()
      });
      active = null;
    }
  }

  return {
    listInstalled,
    isInstalled,
    install,
    uninstall,
    launch,
    unmountActive
  };
}

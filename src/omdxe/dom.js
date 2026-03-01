function requireElement(id) {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing required element: #${id}`);
  }
  return node;
}

export function getDockDom() {
  return {
    ramFrame: requireElement("ram-frame"),
    ramRefresh: requireElement("ram-refresh"),
    codexLog: requireElement("codex-log"),
    dockForm: requireElement("dock-form"),
    dockInput: requireElement("dock-input"),
    dockSend: requireElement("dock-send")
  };
}

export function installKeyboardDock() {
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

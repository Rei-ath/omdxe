function requireElement(id) {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing required element: #${id}`);
  }
  return node;
}

function optionalElement(id) {
  return document.getElementById(id);
}

export function getDockDom() {
  return {
    ramFrame: requireElement("ram-frame"),
    dock: requireElement("dock"),
    dockInner: requireElement("dock-inner"),
    dockTopline: requireElement("dock-topline"),
    ramRefresh: requireElement("ram-refresh"),
    codexLog: requireElement("codex-log"),
    dockForm: requireElement("dock-form"),
    dockInput: requireElement("dock-input"),
    dockSend: requireElement("dock-send"),
    dockProcessing: requireElement("dock-processing"),
    dockSessionMeta: optionalElement("dock-session-meta"),
    dockSessionBuzz: optionalElement("dock-session-buzz"),
    ramResetDialog: requireElement("ram-reset-dialog"),
    ramResetConfirm: requireElement("ram-reset-confirm"),
    ramResetExit: requireElement("ram-reset-exit")
  };
}

export function installKeyboardDock(options = {}) {
  const dockEl = options?.dockEl || null;
  const vv = window.visualViewport;
  let lastOffset = -1;
  let lastDockHeight = -1;

  const apply = () => {
    if (lastOffset !== 0) {
      document.documentElement.style.setProperty("--keyboard-offset", "0px");
      lastOffset = 0;
    }

    if (dockEl) {
      const dockHeight = Math.max(0, Math.round(dockEl.getBoundingClientRect().height));
      if (dockHeight > 0 && dockHeight !== lastDockHeight) {
        document.documentElement.style.setProperty("--dock-height", `${dockHeight}px`);
        lastDockHeight = dockHeight;
      }
    }
  };

  if (vv) {
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
  }

  window.addEventListener("orientationchange", () => setTimeout(apply, 120));

  if (dockEl && "ResizeObserver" in window) {
    const observer = new ResizeObserver(() => apply());
    observer.observe(dockEl);
  }

  apply();
  return apply;
}

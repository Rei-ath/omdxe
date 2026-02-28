export function createCapabilityBridge() {
  async function inspect() {
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;

    const entries = [
      {
        id: "clipboard",
        label: "Clipboard",
        available: Boolean(navigator.clipboard?.writeText),
        detail: "Write text to clipboard"
      },
      {
        id: "vibration",
        label: "Vibration",
        available: typeof navigator.vibrate === "function",
        detail: "Haptic pulse on supported devices"
      },
      {
        id: "notification",
        label: "Notifications",
        available: "Notification" in window,
        detail: "System notifications with permission"
      },
      {
        id: "share",
        label: "Share Sheet",
        available: typeof navigator.share === "function",
        detail: "Native share dialog"
      },
      {
        id: "network-info",
        label: "Network Info",
        available: Boolean(connection),
        detail: connection
          ? `${connection.effectiveType || "unknown"}, RTT ${connection.rtt || "n/a"}`
          : "Not exposed in this browser"
      },
      {
        id: "workers",
        label: "Web Workers",
        available: typeof Worker === "function",
        detail: "Background compute threads"
      }
    ];

    return {
      entries,
      device: {
        userAgent: navigator.userAgent,
        cores: navigator.hardwareConcurrency || "n/a",
        memoryGb: navigator.deviceMemory || "n/a"
      }
    };
  }

  async function copyText(text) {
    if (!navigator.clipboard?.writeText) {
      return fail("Clipboard API is unavailable in this context.");
    }
    try {
      await navigator.clipboard.writeText(text);
      return ok(`Copied ${text.length} characters.`);
    } catch (err) {
      return fail(`Clipboard write failed: ${err.message}`);
    }
  }

  async function vibrate(pattern = [60, 40, 60]) {
    if (typeof navigator.vibrate !== "function") {
      return fail("Vibration API is unavailable.");
    }
    const accepted = navigator.vibrate(pattern);
    return accepted ? ok("Vibration request accepted.") : fail("Vibration request was rejected.");
  }

  async function notify(title, body) {
    if (!("Notification" in window)) {
      return fail("Notification API is unavailable.");
    }

    let permission = Notification.permission;
    if (permission === "default") {
      permission = await Notification.requestPermission();
    }

    if (permission !== "granted") {
      return fail(`Notification permission is ${permission}.`);
    }

    new Notification(title, { body });
    return ok("Notification dispatched.");
  }

  async function share(data) {
    if (typeof navigator.share !== "function") {
      return fail("Share API is unavailable.");
    }

    try {
      await navigator.share(data);
      return ok("Share dialog completed.");
    } catch (err) {
      return fail(`Share failed: ${err.message}`);
    }
  }

  return {
    inspect,
    copyText,
    vibrate,
    notify,
    share
  };
}

function ok(detail) {
  return { ok: true, detail };
}

function fail(detail) {
  return { ok: false, detail };
}

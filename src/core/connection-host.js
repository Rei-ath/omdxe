import { CONNECTION_MODES, recommendConnection } from "./connection-modes.js";

export function createConnectionHost(bus) {
  const hostId = `host-${Math.random().toString(36).slice(2, 10)}`;
  let mode = null;
  let channel = null;

  function listModes() {
    return CONNECTION_MODES;
  }

  function start(nextMode) {
    stop();

    if (nextMode === "broadcast") {
      channel = new BroadcastChannel("shivy-runtime-host");
      mode = nextMode;

      channel.onmessage = (event) => {
        emit("host:message", { mode, payload: event.data });
      };

      const announce = {
        type: "host:announce",
        hostId,
        at: Date.now()
      };
      channel.postMessage(announce);
      emit("host:started", { mode, hostId });
      return {
        ok: true,
        mode,
        hostId,
        detail: "Broadcast host started for same-browser peers."
      };
    }

    if (nextMode === "webrtc") {
      mode = nextMode;
      emit("host:pending", { mode, hostId });
      return {
        ok: false,
        mode,
        hostId,
        detail: "WebRTC host path selected. Add signaling to complete peer setup."
      };
    }

    if (nextMode === "websocket") {
      mode = nextMode;
      emit("host:pending", { mode, hostId });
      return {
        ok: false,
        mode,
        hostId,
        detail: "WebSocket relay selected. Requires backend endpoint for live host sessions."
      };
    }

    mode = nextMode;
    emit("host:blocked", { mode, hostId });
    return {
      ok: false,
      mode,
      hostId,
      detail: "Selected mode is not hostable from a normal browser tab."
    };
  }

  function stop() {
    if (channel) {
      channel.close();
      channel = null;
    }

    if (mode) {
      emit("host:stopped", { mode, hostId });
    }

    mode = null;
  }

  function send(message) {
    if (mode === "broadcast" && channel) {
      const payload = {
        type: "host:message",
        hostId,
        message,
        at: Date.now()
      };
      channel.postMessage(payload);
      emit("host:message:sent", { mode, payload });
      return {
        ok: true,
        payload
      };
    }

    return {
      ok: false,
      error: "Active host mode does not support direct send in this starter."
    };
  }

  function getState() {
    return {
      mode,
      hostId,
      active: Boolean(channel)
    };
  }

  function recommend(preferences) {
    return recommendConnection(preferences);
  }

  function emit(type, detail) {
    bus.emit("runtime:event", {
      type,
      time: Date.now(),
      ...detail
    });
  }

  return {
    listModes,
    start,
    stop,
    send,
    getState,
    recommend
  };
}

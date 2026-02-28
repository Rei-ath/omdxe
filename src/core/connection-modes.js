export const CONNECTION_MODES = [
  {
    id: "broadcast",
    name: "BroadcastChannel Mesh",
    scope: "Same browser profile and origin",
    canHostInBrowser: true,
    backendRequired: false,
    feasibility: 95,
    notes: "Best immediate host mode for local multi-tab runtime sessions."
  },
  {
    id: "webrtc",
    name: "WebRTC DataChannel",
    scope: "Cross-device P2P",
    canHostInBrowser: true,
    backendRequired: "Signaling only",
    feasibility: 78,
    notes: "Best pure-browser cross-device option; requires signaling exchange."
  },
  {
    id: "websocket",
    name: "WebSocket Relay",
    scope: "Cross-device via backend relay",
    canHostInBrowser: false,
    backendRequired: true,
    feasibility: 88,
    notes: "Most stable production option if backend is allowed."
  },
  {
    id: "http-listener",
    name: "Direct HTTP Listener",
    scope: "Raw TCP listener from tab",
    canHostInBrowser: false,
    backendRequired: false,
    feasibility: 12,
    notes: "Not available in normal browser security model."
  }
];

export function recommendConnection({ crossDevice, backendAllowed }) {
  if (!crossDevice) {
    return {
      mode: byId("broadcast"),
      reason: "Same-device sessions are fastest and fully browser-hostable through BroadcastChannel."
    };
  }

  if (backendAllowed) {
    return {
      mode: byId("websocket"),
      reason: "For cross-device reliability, a relay backend with WebSocket is the most operationally feasible."
    };
  }

  return {
    mode: byId("webrtc"),
    reason: "Without backend relay, WebRTC is the feasible cross-device host path, with signaling as the only helper."
  };
}

function byId(id) {
  return CONNECTION_MODES.find((mode) => mode.id === id);
}

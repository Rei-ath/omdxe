export function createEventBus() {
  const listeners = new Map();

  function on(type, handler) {
    if (!listeners.has(type)) {
      listeners.set(type, new Set());
    }
    listeners.get(type).add(handler);
    return () => listeners.get(type)?.delete(handler);
  }

  function emit(type, payload) {
    const handlers = listeners.get(type);
    if (!handlers) {
      return;
    }
    for (const handler of handlers) {
      handler(payload);
    }
  }

  return { on, emit };
}

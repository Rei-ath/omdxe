import { createEventBus } from "./event-bus.js";
import { createMemoryStore } from "./memory-store.js";
import { createTaskEngine } from "./task-engine.js";

export function createRuntime() {
  const bus = createEventBus();
  const store = createMemoryStore();
  const engine = createTaskEngine(new URL("../worker/task-worker.js", import.meta.url));
  const commands = new Map();

  function registerCommand(name, handler) {
    commands.set(name, handler);
    bus.emit("runtime:event", { type: "command:registered", name, time: Date.now() });
  }

  async function execute(text) {
    const [name, ...parts] = text.trim().split(/\s+/);
    if (!name) {
      throw new Error("empty command");
    }

    const handler = commands.get(name);
    if (!handler) {
      throw new Error(`unknown command: ${name}`);
    }

    bus.emit("runtime:event", { type: "command:started", name, time: Date.now() });
    const result = await handler(parts.join(" "));
    bus.emit("runtime:event", { type: "command:finished", name, time: Date.now() });
    return result;
  }

  return {
    bus,
    store,
    engine,
    registerCommand,
    execute
  };
}

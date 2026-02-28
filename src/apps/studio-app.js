export function mountStudio(runtime, dom) {
  runtime.registerCommand("uppercase", async (input) => {
    return input.toUpperCase();
  });

  runtime.registerCommand("stats", async (input) => {
    const values = input
      .split(",")
      .map((x) => Number(x.trim()))
      .filter((x) => Number.isFinite(x));

    if (values.length === 0) {
      throw new Error("stats expects comma-separated numbers");
    }

    return runtime.engine.run("stats", { values });
  });

  dom.cmdForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const raw = dom.cmdInput.value;
    try {
      const out = await runtime.execute(raw);
      dom.cmdOutput.textContent = pretty(out);
    } catch (err) {
      dom.cmdOutput.textContent = `Error: ${err.message}`;
    }
  });

  dom.fileForm.addEventListener("submit", (event) => {
    event.preventDefault();
    runtime.store.writeFile(dom.fileName.value, dom.fileValue.value);
    dom.fileOutput.textContent = pretty({
      files: runtime.store.listFiles(),
      snapshot: runtime.store.snapshot()
    });
    runtime.bus.emit("runtime:event", { type: "memory:file:write", path: dom.fileName.value, time: Date.now() });
  });

  runtime.bus.on("runtime:event", (evt) => {
    const line = `${new Date(evt.time).toLocaleTimeString()} | ${evt.type}${evt.name ? ` (${evt.name})` : ""}${evt.path ? ` ${evt.path}` : ""}`;
    const current = dom.eventLog.textContent;
    dom.eventLog.textContent = [line, ...current.split("\n").filter(Boolean)].slice(0, 14).join("\n");
  });
}

function pretty(value) {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value, null, 2);
}

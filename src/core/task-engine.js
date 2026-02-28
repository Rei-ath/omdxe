export function createTaskEngine(url) {
  const worker = new Worker(url, { type: "module" });
  const inflight = new Map();
  let seq = 0;

  worker.onmessage = (event) => {
    const { id, ok, result, error } = event.data;
    const entry = inflight.get(id);
    if (!entry) {
      return;
    }
    inflight.delete(id);
    if (ok) {
      entry.resolve(result);
    } else {
      entry.reject(new Error(error || "worker task failed"));
    }
  };

  function run(type, payload) {
    const id = ++seq;
    worker.postMessage({ id, type, payload });
    return new Promise((resolve, reject) => {
      inflight.set(id, { resolve, reject });
    });
  }

  return {
    run,
    close() {
      worker.terminate();
    }
  };
}

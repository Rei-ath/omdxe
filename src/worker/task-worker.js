self.onmessage = (event) => {
  const { id, type, payload } = event.data;
  try {
    const result = runTask(type, payload);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err.message });
  }
};

function runTask(type, payload) {
  if (type === "stats") {
    const values = payload.values;
    const count = values.length;
    const sum = values.reduce((a, b) => a + b, 0);
    const mean = sum / count;
    const sorted = [...values].sort((a, b) => a - b);
    const median = count % 2
      ? sorted[(count - 1) / 2]
      : (sorted[count / 2 - 1] + sorted[count / 2]) / 2;
    const min = sorted[0];
    const max = sorted[sorted.length - 1];

    return {
      count,
      sum,
      mean,
      median,
      min,
      max,
      spread: max - min
    };
  }

  throw new Error(`unknown task: ${type}`);
}

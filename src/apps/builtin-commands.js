export function registerBuiltinCommands(runtime) {
  runtime.registerCommand("uppercase", async (input) => input.toUpperCase());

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

  runtime.registerCommand("echo", async (input) => input);
}

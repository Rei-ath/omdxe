export function mount({ app, runtime, mountNode }) {
  mountNode.innerHTML = `
    <section>
      <h3>${escapeHtml(app.name)}</h3>
      <p>Simple command workspace running in browser RAM.</p>

      <form id="shivy-cmd-form" class="row">
        <input id="shivy-cmd-input" type="text" value="stats 2,8,5,3,9" />
        <button type="submit">Run</button>
      </form>
      <p class="hint">Try <code>echo hi</code>, <code>uppercase hello</code>, <code>stats 1,2,3</code>.</p>

      <pre id="shivy-cmd-output">ready</pre>
    </section>
  `;

  const form = mountNode.querySelector("#shivy-cmd-form");
  const input = mountNode.querySelector("#shivy-cmd-input");
  const output = mountNode.querySelector("#shivy-cmd-output");

  const onSubmit = async (event) => {
    event.preventDefault();
    try {
      const result = await runtime.execute(input.value);
      output.textContent = pretty(result);
    } catch (err) {
      output.textContent = `Error: ${err.message}`;
    }
  };

  form.addEventListener("submit", onSubmit);

  return {
    unmount() {
      form.removeEventListener("submit", onSubmit);
      mountNode.innerHTML = "";
    }
  };
}

function pretty(value) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

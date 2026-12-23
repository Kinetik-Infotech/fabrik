const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function passwordField(label, name, autocomplete, extra = "") {
  return `<div class="field"><label for="${name}">${esc(label)}</label>
        <div class="pw"><input id="${name}" name="${name}" type="password" autocomplete="${esc(autocomplete)}" ${extra} required>
        <button type="button" class="quiet reveal" aria-pressed="false" aria-controls="${name}" aria-label="Show password">Show</button></div></div>`;
}

export function wirePassword(root) {
  for (const button of root.querySelectorAll("button.reveal")) {
    const field = root.querySelector(`#${button.getAttribute("aria-controls")}`);
    button.onclick = () => {
      const show = field.type === "password";
      field.type = show ? "text" : "password";
      button.textContent = show ? "Hide" : "Show";
      button.setAttribute("aria-pressed", String(show));
    };
  }
}

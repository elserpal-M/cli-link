const choices = [
  ["trustWorkspace", "Trust this directory and its Git repository"],
  ["skipWelcome", "Skip the Claude welcome screen"],
  ["useWindowsSandbox", "Use Windows sandbox without administrator setup"],
  ["confirmFullAccess", "Confirm the warning when full access is selected"],
  ["panelApprovals", "Handle tool approvals in the panel"],
];
const element = (tag, text) => {
  const value = document.createElement(tag);
  if (text) { value.textContent = text; value.dataset.i18n = text; }
  return value;
};

// Compact keeps the group name for assistive technology only and moves the two
// notes into the mode's hover text.
export function createStartupOptions(t, { compact = false, defaultWithFullAccess = false } = {}) {
  const root = element("fieldset");
  root.className = "terminal-startup-options terminal-field-wide";
  const legend = element("legend", "Startup choices");
  if (compact) { legend.className = "visually-hidden"; root.classList.add("compact"); }
  root.append(legend);
  const label = element("label");
  label.className = "terminal-field";
  const mode = element("select");
  for (const [value, caption] of [["manual", "Choose in the native CLI"], ["saved", "Use saved choices at launch"]]) {
    const option = element("option", caption); option.value = value; mode.append(option);
  }
  label.append(element("span", "Startup mode"), mode);
  const fields = new Map();
  const options = element("div");
  for (const [key, caption] of choices) {
    const row = element("label"); row.className = "terminal-receive-option";
    const input = element("input"); input.type = "checkbox"; input.name = key;
    row.append(input, element("span", caption)); options.append(row); fields.set(key, input);
  }
  const notes = ["Saved choices apply only to this window on launch, resume or task dispatch. Execution permissions stay as selected. Login and account confirmations remain in the native CLI.",
    "Choices already saved in the native CLI remain in place."];
  if (compact) root.append(label, options);
  else {
    const [hint, manualHint] = notes.map(note => element("p", note));
    hint.className = "muted";
    manualHint.className = "muted";
    root.append(label, options, hint, manualHint);
  }
  let agentType = "codex";
  let useDefault = defaultWithFullAccess;
  root.addEventListener("change", () => { useDefault = false; });
  return {
    root,
    read() {
      return { mode: mode.value, trustWorkspace: fields.get("trustWorkspace").checked,
        skipWelcome: agentType !== "codex" && fields.get("skipWelcome").checked,
        useWindowsSandbox: agentType === "codex" && fields.get("useWindowsSandbox").checked,
        confirmFullAccess: fields.get("confirmFullAccess").checked,
        ...(agentType !== "antigravity" && fields.get("panelApprovals").checked ? { panelApprovals: true } : {}) };
    },
    set(value) {
      useDefault = false;
      mode.value = value?.mode === "saved" ? "saved" : "manual";
      for (const [key, input] of fields) input.checked = value?.[key] === true;
    },
    paint({ type, fullAccess = false, disabled = false, hidden = false }) {
      agentType = type;
      if (useDefault) {
        mode.value = fullAccess ? "saved" : "manual";
        for (const [key, input] of fields)
          input.checked = fullAccess && (key === "trustWorkspace" || key === "confirmFullAccess" || key === "skipWelcome" && type !== "codex");
      }
      root.hidden = hidden;
      mode.disabled = disabled;
      options.hidden = mode.value !== "saved";
      for (const [key, input] of fields) {
        input.closest("label").hidden = key === "skipWelcome" && type === "codex" || key === "useWindowsSandbox" && type !== "codex"
          || type === "antigravity" && ["panelApprovals", "confirmFullAccess"].includes(key);
        input.disabled = disabled || options.hidden;
      }
      fields.get("skipWelcome").closest("label").querySelector("span").dataset.i18n = type === "antigravity"
        ? "Skip first-run setup" : "Skip the Claude welcome screen";
      for (const value of root.querySelectorAll("[data-i18n]")) value.textContent = t(value.dataset.i18n);
      if (compact) label.title = notes.map(note => t(note)).join(" ");
    },
  };
}

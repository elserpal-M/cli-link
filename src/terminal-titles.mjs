import path from "node:path";

const clientName = agentType => agentType === "codex" ? "Codex CLI"
  : agentType === "antigravity" ? "Antigravity CLI" : "Claude Code";

export function defaultTerminalTitle(record) {
  const directory = path.win32.basename(String(record.cwd ?? "").replace(/[\\/]+$/, ""));
  return `${clientName(record.agentType)}${directory ? ` · ${directory}` : ""}`.slice(0, 120);
}

export function usesNativeTerminalTitle(record, session) {
  return record.agentType === "claude" && Boolean(session?.title)
    && (session.titleSource === "custom" || record.titleSource === "default");
}

// A window's name is stable across channel changes. Older launchers appended
// the selected channel to both generated and manual names; remove only an exact
// trailing channel label witnessed in this window's own records.
export function terminalDisplayTitle(record, session) {
  let title = String((usesNativeTerminalTitle(record, session) ? session.title : record.title) ?? "").trim();
  const channels = [record.recordedChannel, record.channel, record.channelSwitch?.channel,
    ...(record.history ?? []).filter(entry => ["channel_prepared", "channel_reload_requested"].includes(entry.event)).map(entry => entry.channel)];
  const names = [...new Set(channels.map(channel => channel?.name).filter(name => typeof name === "string" && name.trim()).map(name => name.trim()))];
  for (const name of names.sort((a, b) => b.length - a.length)) {
    const suffix = ` · ${name}`;
    if (title.endsWith(suffix)) { title = title.slice(0, -suffix.length).trim(); break; }
  }
  if (!title || record.titleSource === "default" && title === clientName(record.agentType)) return defaultTerminalTitle(record);
  return title;
}

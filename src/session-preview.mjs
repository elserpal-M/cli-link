import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

// Read visible text on demand; never return tool arguments/results or reasoning.
export async function readSessionPreview(session, agentType, before = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(before) || before < 0) throw Object.assign(new Error("invalid_session"), { code: "invalid_session" });
  const messages = [];
  let index = 0;
  for (const file of (session.files?.map(entry => entry.file) ?? [session.file]).sort()) {
    const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const item = agentType === "codex" ? entry.payload : entry.message;
        if (agentType === "codex" && (entry.type !== "response_item" || item?.type !== "message" || item.channel && !["final", "commentary"].includes(item.channel))) continue;
        if (agentType === "claude" && (!["user", "assistant"].includes(entry.type) || entry.isMeta)) continue;
        if (!["user", "assistant"].includes(item?.role)) continue;
        const text = typeof item.content === "string" ? item.content : (Array.isArray(item.content) ? item.content : [])
          .filter(part => ["text", "input_text", "output_text"].includes(part.type) && typeof part.text === "string").map(part => part.text).join("\n");
        if (!text) continue;
        const current = index++;
        if (current >= before) break;
        messages.push({ index: current, role: item.role, text: text.slice(0, 8000), truncated: text.length > 8000 });
        if (messages.length > 20) messages.shift();
      }
    } finally { lines.close(); lines.input.destroy(); }
    if (index > before) break;
  }
  let budget = 32000;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!budget) { messages.splice(0, i + 1); break; }
    if (messages[i].text.length > budget) { messages[i].text = messages[i].text.slice(0, budget); messages[i].truncated = true; }
    budget -= messages[i].text.length;
  }
  return { messages, nextBefore: messages[0]?.index > 0 ? messages[0].index : null };
}

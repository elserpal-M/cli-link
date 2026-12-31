// Some Responses providers send only text deltas between created and completed.
// Wait for the matching successful completion before reconstructing a message.
const maxBytes = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function frameEvent(bytes) {
  let name, data = [];
  try {
    for (const line of utf8.decode(bytes).split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:") && name === undefined) name = line.slice(6).trim();
      else return null;
    }
    if (!data.length && !name) return { type: "keepalive" };
    const event = JSON.parse(data.join("\n"));
    return typeof event?.type === "string" && (!name || name === event.type) ? event : null;
  } catch { return null; }
}

function emptyResponse(response, status) {
  return response?.status === status && typeof response.id === "string" && response.id.length > 0
    && !response.error && !response.incomplete_details && Array.isArray(response.output) && !response.output.length;
}
function partialResponseStatus(event, responseId) {
  const response = event?.response;
  if (response?.id !== responseId || !Array.isArray(response.output) || response.output.length) return null;
  if (event.type === "response.failed" && response.status === "failed"
    && response.error && typeof response.error === "object") return "incomplete";
  if (event.type === "response.incomplete" && response.status === "incomplete"
    && response.incomplete_details && typeof response.incomplete_details === "object") return "incomplete";
  return null;
}

export class ResponseTextStream {
  constructor(write) {
    this.write = write;
    this.frame = [];
    this.frameBytes = 0;
    this.lineBytes = 0;
    this.lastByte = 0;
    this.held = [];
    this.heldBytes = 0;
    this.text = "";
    this.textDone = null;
    this.partDone = null;
    this.passthrough = false;
    this.repaired = false;
    this.missingCreated = false;
  }

  flush() {
    for (const row of this.held) this.write(row.bytes);
    for (const chunk of this.frame) this.write(chunk);
    this.held = []; this.frame = [];
    this.text = ""; this.textDone = null; this.partDone = null;
    this.passthrough = true;
  }

  hold(bytes, event) {
    this.held.push({ bytes, event });
    this.heldBytes += bytes.length;
  }

  feed(chunk) {
    if (this.passthrough) return this.write(chunk);
    let start = 0, pos = 0;
    while (pos < chunk.length) {
      const lf = chunk.indexOf(10, pos);
      const end = lf < 0 ? chunk.length : lf;
      this.lineBytes += end - pos;
      if (end > pos) this.lastByte = chunk[end - 1];
      if (lf < 0) break;
      pos = lf + 1;
      const blank = !this.lineBytes || this.lineBytes === 1 && this.lastByte === 13;
      this.lineBytes = 0;
      if (!blank) continue;
      const part = chunk.subarray(start, pos);
      this.frameBytes += part.length;
      if (this.heldBytes + this.frameBytes > maxBytes) {
        this.flush(); this.write(part);
      } else {
        const bytes = this.frame.length ? Buffer.concat([...this.frame, part], this.frameBytes) : part;
        this.frame = []; this.frameBytes = 0;
        this.accept(bytes);
      }
      start = pos;
      if (this.passthrough) break;
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      if (!this.passthrough && this.heldBytes + this.frameBytes + rest.length > maxBytes) this.flush();
      if (this.passthrough) this.write(rest);
      else { this.frame.push(rest); this.frameBytes += rest.length; }
    }
  }

  accept(bytes) {
    const event = frameEvent(bytes);
    if (!this.held.length && event?.type === "response.created" && !this.responseId && emptyResponse(event.response, "in_progress")) {
      this.responseId = event.response.id;
      this.write(bytes); return;
    }
    if (event?.type === "response.in_progress" && !this.responseId && emptyResponse(event.response, "in_progress")) {
      this.responseId = event.response.id;
      this.missingCreated = true;
      this.hold(bytes, event); return;
    }
    if (event?.type === "keepalive" || event?.type === "response.in_progress"
      && this.responseId === event.response?.id && emptyResponse(event.response, "in_progress")) {
      if (this.held.length) this.hold(bytes, event);
      else this.write(bytes);
      return;
    }
    const heldText = this.held.find(row => row.event.type === "response.output_text.delta")?.event;
    if (event?.type === "response.output_text.delta" && event.output_index === 0 && event.content_index === 0
      && typeof event.item_id === "string" && event.item_id.length > 0 && typeof event.delta === "string"
      && !this.textDone && !this.partDone
      && (!heldText || heldText.item_id === event.item_id)) {
      if (!this.responseId) this.missingCreated = true;
      this.text += event.delta;
      this.hold(bytes, event); return;
    }
    const samePart = this.held.length && event?.item_id === this.held[0].event.item_id
      && event.output_index === 0 && event.content_index === 0;
    if (samePart && event.type === "response.output_text.done" && !this.textDone && !this.partDone && event.text === this.text) {
      this.textDone = event;
      this.hold(bytes, event); return;
    }
    if (samePart && event.type === "response.content_part.done" && !this.partDone
      && event.part?.type === "output_text" && event.part.text === this.text && Array.isArray(event.part.annotations)) {
      this.partDone = event;
      this.hold(bytes, event); return;
    }
    if (this.missingCreated && !this.responseId && event?.type === "response.completed"
      && emptyResponse(event.response, "completed")) this.responseId = event.response.id;
    if (this.held.length && event?.type === "response.completed" && event.response?.id === this.responseId
      && emptyResponse(event.response, "completed") && this.text.length) {
      this.complete(event, "completed"); return;
    }
    const partialStatus = this.held.length && this.text.length && partialResponseStatus(event, this.responseId);
    if (partialStatus) {
      this.complete(event, partialStatus); return;
    }
    // A normal item start takes the fast path for the rest of the response.
    // Errors, tools, multiple items, and ambiguous streams retain their bytes.
    this.flush(); this.write(bytes);
  }

  complete(terminal, itemStatus) {
    const first = this.held.find(row => row.event.type === "response.output_text.delta").event;
    const where = { output_index: 0, content_index: 0, item_id: first.item_id };
    const item = { type: "message", id: first.item_id, role: "assistant", status: "in_progress", content: [] };
    const part = { type: "output_text", text: "", annotations: [] };
    let seq = this.missingCreated ? 0 : first.sequence_number;
    const emit = event => {
      if (Number.isSafeInteger(seq)) event.sequence_number = seq++;
      this.write(Buffer.from("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n"));
    };
    if (this.missingCreated) emit({ type: "response.created", response: { id: this.responseId, status: "in_progress", output: [] } });
    const firstTextIndex = this.held.findIndex(row => row.event.type === "response.output_text.delta");
    for (const row of this.held.slice(0, firstTextIndex)) {
      if (row.event.type === "keepalive") this.write(row.bytes);
      else emit(row.event);
    }
    emit({ type: "response.output_item.added", output_index: 0, item });
    emit({ type: "response.content_part.added", ...where, part });
    const textDone = { type: "response.output_text.done", ...where, text: this.text };
    for (const row of this.held.slice(firstTextIndex)) {
      if (row.event.type === "keepalive") this.write(row.bytes);
      else {
        if (row.event.type === "response.content_part.done" && !this.textDone) emit(textDone);
        emit(row.event);
      }
    }
    const completedPart = this.partDone?.part ?? { ...part, text: this.text };
    item.status = itemStatus;
    item.content = [completedPart];
    if (!this.textDone && !this.partDone) emit(textDone);
    if (!this.partDone) emit({ type: "response.content_part.done", ...where, part: completedPart });
    emit({ type: "response.output_item.done", output_index: 0, item });
    emit({ ...terminal, response: { ...terminal.response, output: [item] } });
    this.repaired = true;
    this.held = []; this.passthrough = true;
    this.text = ""; this.textDone = null; this.partDone = null;
  }
}

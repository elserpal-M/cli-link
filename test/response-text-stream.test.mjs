import assert from "node:assert/strict";
import test from "node:test";
import { ResponseTextStream } from "../src/response-text-stream.mjs";

const response = { id: "resp_fixture", status: "in_progress", output: [] };
const created = { type: "response.created", response };
const completed = { type: "response.completed", response: { ...response, status: "completed", usage: { output_tokens: 4 } } };
const where = { item_id: "msg_fixture", output_index: 0, content_index: 0 };
const delta = text => ({ type: "response.output_text.delta", ...where, delta: text });
const frame = value => Buffer.from("event: " + value.type + "\r\ndata: " + JSON.stringify(value) + "\r\n\r\n");
const encode = events => {
  let sequence = 0;
  return Buffer.concat(events.map(event => Buffer.isBuffer(event) ? event : frame({ ...event, sequence_number: sequence++ })));
};
const decode = bytes => bytes.toString().split(/\r?\n/).filter(line => line.startsWith("data: "))
  .map(line => JSON.parse(line.slice(6)));

function relay(bytes, step = bytes.length) {
  const chunks = [];
  const stream = new ResponseTextStream(chunk => chunks.push(chunk));
  for (let i = 0; i < bytes.length; i += step) stream.feed(bytes.subarray(i, i + step));
  stream.flush();
  return Buffer.concat(chunks);
}

test("reconstructs one successful orphan text message across split UTF-8 and CRLF frames", () => {
  const bytes = encode([created, delta("第一步\n"), delta("第二步。"), completed]);
  const expected = "第一步\n第二步。";
  for (const step of [1, 7, bytes.length]) {
    const output = relay(bytes, step);
    const rows = output.toString().split(/\r?\n/).filter(s => s.startsWith("data: ")).map(s => JSON.parse(s.slice(6)));
    assert.deepEqual(rows.map(e => e.type), ["response.created", "response.output_item.added", "response.content_part.added",
      "response.output_text.delta", "response.output_text.delta", "response.output_text.done", "response.content_part.done",
      "response.output_item.done", "response.completed"]);
    assert.deepEqual(rows.map(e => e.sequence_number), rows.map((_, i) => i));
    assert.equal(rows[1].item.id, where.item_id);
    assert.equal(rows[1].item.role, "assistant");
    assert.equal(rows[2].part.text, "");
    assert.equal(rows[3].delta + rows[4].delta, expected);
    assert.equal(rows[5].text, expected);
    assert.equal(rows[6].part.text, expected);
    assert.deepEqual(rows[7].item, rows[8].response.output[0]);
    assert.equal(rows[8].response.output[0].content[0].text, expected);
    assert.deepEqual(rows[8].response.usage, completed.response.usage);
    assert.deepEqual(relay(output, step), output, "a second compatible relay does not wrap it again");
  }
});

test("reconstructs a single successful text item when response.created is missing", () => {
  const heartbeat = Buffer.from(": upstream heartbeat\n\n");
  const bytes = encode([heartbeat, delta("orphaned "), delta("reply"), completed]);
  const output = relay(bytes, 7), rows = decode(output);

  assert.deepEqual(rows.map(event => event.type), ["response.created", "response.output_item.added", "response.content_part.added",
    "response.output_text.delta", "response.output_text.delta", "response.output_text.done", "response.content_part.done",
    "response.output_item.done", "response.completed"]);
  assert.equal(rows[0].response.id, response.id);
  assert.equal(rows[1].item.id, where.item_id);
  assert.equal(rows.at(-1).response.output[0].content[0].text, "orphaned reply");
  assert.deepEqual(rows.map(event => event.sequence_number), rows.map((_, index) => index));
  assert.ok(output.toString().includes(": upstream heartbeat"));
  assert.deepEqual(relay(output, 1), output);
});

test("reconstructs missing response.created around a response.in_progress event", () => {
  const progress = { type: "response.in_progress", response };
  const bytes = encode([progress, delta("progressive "), delta("reply"), completed]);
  const rows = decode(relay(bytes, 7));

  assert.deepEqual(rows.map(event => event.type), ["response.created", "response.in_progress", "response.output_item.added",
    "response.content_part.added", "response.output_text.delta", "response.output_text.delta", "response.output_text.done",
    "response.content_part.done", "response.output_item.done", "response.completed"]);
  assert.equal(rows[0].response.id, response.id);
  assert.equal(rows[1].response.id, response.id);
  assert.equal(rows.at(-1).response.output[0].content[0].text, "progressive reply");
  assert.deepEqual(rows.map(event => event.sequence_number), rows.map((_, index) => index));
});

test("passes through the first native item immediately and preserves the remaining raw chunks", () => {
  const received = [];
  const stream = new ResponseTextStream(chunk => received.push(chunk));
  const first = frame(created), added = frame({ type: "response.output_item.added", output_index: 0,
    item: { type: "message", id: where.item_id, role: "assistant", content: [], status: "in_progress" } });
  stream.feed(first); assert.deepEqual(Buffer.concat(received), first);
  stream.feed(added); assert.deepEqual(Buffer.concat(received), Buffer.concat([first, added]));
  const partial = frame(delta("ok")).subarray(0, 3);
  stream.feed(partial); assert.equal(received.at(-1), partial);
});

test("repairs successful orphan text around heartbeats and matching text endings", async t => {
  const text = "第一步。";
  const heartbeat = Buffer.from(": fixture heartbeat\r\n\r\n");
  const progress = { type: "response.in_progress", response };
  const textDone = { type: "response.output_text.done", ...where, text, logprobs: [] };
  const part = { type: "output_text", text, annotations: [{ type: "url_citation", start_index: 0, end_index: 3,
    title: "Fixture", url: "https://fixture.invalid/source" }] };
  const partDone = { type: "response.content_part.done", ...where, part };
  const cases = [
    ["heartbeat between deltas", [created, delta("第一"), heartbeat, delta("步。"), completed]],
    ["matching progress between deltas", [created, delta("第一"), progress, delta("步。"), completed]],
    ["text ending", [created, delta(text), textDone, completed]],
    ["content ending with annotations", [created, delta(text), partDone, completed]],
    ["both endings", [created, delta(text), textDone, partDone, completed]],
    ["heartbeats and progress around both endings", [heartbeat, created, progress, delta("第一"), heartbeat,
      progress, delta("步。"), textDone, heartbeat, partDone, heartbeat, completed]],
  ];
  for (const [name, events] of cases) await t.test(name, () => {
    const bytes = encode(events);
    for (const step of [1, 7, bytes.length]) {
      const output = relay(bytes, step), rows = decode(output);
      assert.equal(rows.filter(event => event.type === "response.output_item.added").length, 1);
      assert.equal(rows.filter(event => event.type === "response.output_item.done").length, 1);
      assert.equal(rows.filter(event => event.type === textDone.type).length, 1);
      assert.equal(rows.filter(event => event.type === partDone.type).length, 1);
      assert.equal(rows.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""), text);
      assert.equal(rows.at(-1).response.output[0].content[0].text, text);
      assert.deepEqual(rows.map(event => event.sequence_number), rows.map((_, i) => i));
      assert.equal(output.toString().split(": fixture heartbeat").length, bytes.toString().split(": fixture heartbeat").length);
      if (events.includes(textDone)) assert.deepEqual(rows.find(event => event.type === textDone.type).logprobs, textDone.logprobs);
      if (events.includes(partDone)) {
        assert.deepEqual(rows.find(event => event.type === partDone.type).part, part);
        assert.deepEqual(rows.at(-1).response.output[0].content[0], part);
      }
      assert.deepEqual(relay(output, step), output);
    }
  });
});

test("repairs orphan partial text before failed and incomplete terminal events", async t => {
  const text = "部分响应";
  const heartbeat = Buffer.from(": upstream heartbeat\n\n");
  const textDone = { type: "response.output_text.done", ...where, text, logprobs: [] };
  const part = { type: "output_text", text, annotations: [] };
  const partDone = { type: "response.content_part.done", ...where, part };
  const cases = [
    ["failed", { type: "response.failed", response: { ...response, status: "failed", error: { type: "upstream_error", code: "UPSTREAM_HTTP_STATUS", message: "synthetic rejection" } } }, []],
    ["incomplete", { type: "response.incomplete", response: { ...response, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }, []],
    ["failed after text ending", { type: "response.failed", response: { ...response, status: "failed", error: { code: "synthetic" } } }, [textDone]],
    ["failed after content ending", { type: "response.failed", response: { ...response, status: "failed", error: { code: "synthetic" } } }, [partDone]],
    ["whitespace partial failure", { type: "response.failed", response: { ...response, status: "failed", error: { code: "synthetic" } } }, [], "   "],
  ];
  for (const [name, terminal, endings, body = text] of cases) await t.test(name, () => {
    const bytes = encode([created, delta(body), heartbeat, ...endings, terminal]);
    for (const step of [1, 7, bytes.length]) {
      const output = relay(bytes, step), rows = decode(output), final = rows.at(-1);
      assert.deepEqual(rows.map(event => event.type), ["response.created", "response.output_item.added", "response.content_part.added",
        "response.output_text.delta", endings.includes(textDone) ? textDone.type : "response.output_text.done",
        endings.includes(partDone) ? partDone.type : "response.content_part.done", "response.output_item.done", terminal.type]);
      assert.equal(rows.at(-2).item.status, "incomplete");
      assert.equal(rows.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""), body);
      assert.deepEqual(final.response.error, terminal.response.error);
      assert.deepEqual(final.response.incomplete_details, terminal.response.incomplete_details);
      assert.equal(final.response.status, terminal.response.status);
      assert.equal(final.response.output[0].content[0].text, body);
      assert.deepEqual(rows.map(event => event.sequence_number), rows.map((_, index) => index));
      assert.notDeepEqual(output, bytes);
      assert.deepEqual(relay(output, step), output);
    }
  });
});

test("keeps buffered endings and heartbeats unchanged when completion is unsafe", async t => {
  const heartbeat = Buffer.from(": heartbeat\n\n");
  const textDone = { type: "response.output_text.done", ...where, text: "text" };
  const partDone = { type: "response.content_part.done", ...where, part: { type: "output_text", text: "text", annotations: [] } };
  const cases = [
    ["different ending text", [{ ...textDone, text: "different" }, completed]],
    ["different ending item", [{ ...textDone, item_id: "msg_other" }, completed]],
    ["different ending output", [{ ...textDone, output_index: 1 }, completed]],
    ["different ending content", [{ ...textDone, content_index: 1 }, completed]],
    ["duplicate text ending", [textDone, textDone, completed]],
    ["delta after text ending", [textDone, delta("more"), completed]],
    ["delta after content ending", [partDone, delta("more"), completed]],
    ["duplicate content ending", [partDone, partDone, completed]],
    ["text ending after content ending", [partDone, textDone, completed]],
    ["different content text", [{ ...partDone, part: { ...partDone.part, text: "different" } }, completed]],
    ["non-text content", [{ ...partDone, part: { type: "refusal", refusal: "refused" } }, completed]],
    ["missing content annotations", [{ ...partDone, part: { type: "output_text", text: "text" } }, completed]],
    ["different progress response", [{ type: "response.in_progress", response: { ...response, id: "resp_other" } }, completed]],
    ["missing terminal event", [textDone, partDone]],
    ["buffer limit includes heartbeat bytes", [Buffer.from(":" + "x".repeat(1024 * 1024) + "\n\n"), completed]],
  ];
  for (const [name, ending] of cases) await t.test(name, () => {
    const bytes = encode([created, delta("text"), heartbeat, ...ending]);
    for (const step of [7, bytes.length]) assert.deepEqual(relay(bytes, step), bytes);
  });
});

test("preserves incomplete, conflicting, rejected, non-text and oversized streams byte for byte", () => {
  const inputs = [
    [created, delta("partial")],
    [created, delta("partial"), { type: "response.failed", response: { ...response, id: "resp_other", status: "failed", error: { code: "policy" } } }],
    [created, delta("partial"), { type: "response.failed", response: { ...response, status: "failed", error: { code: "policy" }, output: [{ type: "function_call" }] } }],
    [created, delta("partial"), { type: "response.failed", response: { ...response, status: "failed" } }],
    [created, delta("partial"), { type: "response.incomplete", response: { ...response, status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "function_call" }] } }],
    [created, delta("partial"), { type: "response.refusal.delta", delta: "refused" }, completed],
    [created, delta("partial"), { type: "response.output_item.added", item: { type: "function_call" } }, completed],
    [created, delta("partial"), { ...completed, response: { ...completed.response, output: [{ type: "function_call" }] } }],
    [created, delta("partial"), { ...completed, response: { ...completed.response, incomplete_details: { reason: "max_output_tokens" } } }],
    [created, delta("first"), { ...delta("other"), item_id: "msg_other" }, completed],
    [created, { ...delta("text"), output_index: 1 }, completed],
    [created, delta(""), completed],
    [created, delta("text"), { ...completed, response: { ...completed.response, id: "resp_other" } }],
    [delta("missing response"), { ...completed, response: { ...completed.response, id: "" } }],
    [created, delta("x".repeat(1024 * 1024)), completed],
  ];
  for (const events of inputs) {
    const bytes = encode(events);
    assert.deepEqual(relay(bytes, 4093), bytes);
  }
  const partial = encode([created, delta("text"), completed]).subarray(0, -2);
  assert.deepEqual(relay(partial, 1), partial);
  const invalid = Buffer.concat([encode([created, delta("text")]), Buffer.from("data: \xff\n\n", "latin1"), frame(completed)]);
  assert.deepEqual(relay(invalid, 7), invalid);
});

import assert from "node:assert/strict";
import test from "node:test";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";

test("JsonlStreamParser extracts session, usage, commands, files, and agent_message", () => {
  const parser = new JsonlStreamParser();

  const chunk1 = [
    JSON.stringify({ type: "thread.started", thread_id: "sess-123" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "i1", type: "reasoning", text: "Checking src/app.ts" },
    }),
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "i2",
        type: "command_execution",
        command: "npm test",
        exit_code: 0,
      },
    }),
  ].join("\n") + "\n";

  const chunk2 = [
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "i3",
        type: "file_change",
        changes: [{ path: "src/app.ts" }, { path: "test/app.test.ts" }],
      },
    }),
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "i4",
        type: "agent_message",
        text: "Updated app.ts and verified tests pass.",
      },
    }),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 25 },
    }),
  ].join("\n") + "\n";

  const ev1 = parser.push(chunk1);
  const ev2 = parser.push(chunk2);
  assert.equal(ev1.length, 4);
  assert.equal(ev2.length, 3);

  const snap = parser.getSnapshot();
  assert.equal(snap.sessionId, "sess-123");
  assert.deepEqual(snap.usage, {
    input_tokens: 100,
    cached_input_tokens: 40,
    output_tokens: 25,
  });
  assert.deepEqual(snap.commandsRun, ["npm test (exit 0)"]);
  assert.deepEqual(snap.filesTouched, ["src/app.ts", "test/app.test.ts"]);
  assert.equal(snap.lastAgentMessage, "Updated app.ts and verified tests pass.");
  assert.equal(snap.errors.length, 0);
});

test("JsonlStreamParser tolerates malformed lines and unknown future schemas", () => {
  const parser = new JsonlStreamParser();

  const evs = parser.push(
    [
      "WARNING: experimental feature enabled",
      JSON.stringify({
        type: "v2.future_event",
        session: { id: "future-sess-9" },
        text: "Final summary from future CLI",
      }),
      JSON.stringify({
        type: "turn.failed",
        error: { message: "rate limit reached" },
      }),
    ].join("\n"),
  );
  const flushed = parser.flush();
  const all = [...evs, ...flushed];

  assert.equal(all.length, 3);
  assert.equal(all[0].kind, "raw");
  assert.equal(all[1].kind, "unknown");
  assert.equal(all[2].kind, "turn_failed");

  const snap = parser.getSnapshot();
  assert.equal(snap.sessionId, "future-sess-9");
  assert.equal(snap.lastAgentMessage, "Final summary from future CLI");
  assert.deepEqual(snap.errors, ["rate limit reached"]);
  assert.ok(snap.rawTailLines.includes("WARNING: experimental feature enabled"));

  const malformedCmdEvents = parser.push(
    `${JSON.stringify({
      type: "item.completed",
      item: { type: "command", cmd: ["echo", { toString: null }] },
    })}\n`,
  );
  assert.equal(malformedCmdEvents.length, 1);
  assert.equal(malformedCmdEvents[0].kind, "command");
});

test("JsonlStreamParser records completed commands once without item.started duplicates", () => {
  const parser = new JsonlStreamParser();
  parser.push(
    [
      JSON.stringify({
        type: "item.started",
        item: { id: "c1", type: "command_execution", command: "npm test" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "c1", type: "command_execution", command: "npm test", exit_code: 0 },
      }),
    ].join("\n") + "\n",
  );
  const snap = parser.getSnapshot();
  assert.deepEqual(snap.commandsRun, ["npm test (exit 0)"]);
  assert.equal(snap.recentActivity.length, 2);
});

test("reasoning capture replaces lifecycle updates, deduplicates, and remains bounded by entries and UTF-8 bytes", () => {
  const parser = new JsonlStreamParser();
  for (const [type, text] of [["item.started", "Inspecting"], ["item.updated", "Inspecting the store"], ["item.completed", "Inspecting the store"]]) {
    parser.parseLine(JSON.stringify({ type, item: { id: "r1", type: "reasoning", text } }));
  }
  assert.deepEqual(parser.getSnapshot().reasoningBlocks, ["Inspecting the store"]);
  for (let i = 0; i < 520; i++) parser.parseLine(JSON.stringify({ type: "item.completed", item: { id: `r${i + 2}`, type: "reasoning", text: `block-${i}` } }));
  assert.equal(parser.getSnapshot().reasoningBlocks.length, 500);
  assert.equal(parser.getSnapshot().reasoningTruncated, true);
  parser.parseLine(JSON.stringify({ type: "item.completed", item: { id: "large", type: "reasoning", text: "中文🙂".repeat(300000) } }));
  const blocks = parser.getSnapshot().reasoningBlocks;
  assert.ok(blocks.reduce((sum, text) => sum + Buffer.byteLength(text), 0) <= 2 * 1024 * 1024);
  assert.ok(blocks.every((text) => !text.includes("�")));
  parser.parseLine('{"type":"turn.failed","error":{"message":"failed despite exit zero"}}');
  assert.equal(parser.getSnapshot().turnFailed, true);
  parser.parseLine('{"type":"turn.completed"}');
  assert.equal(parser.getSnapshot().turnFailed, true);
});

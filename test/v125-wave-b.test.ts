import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runWatch } from "../src/cli/watch.js";
import { loadConfig } from "../src/config.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { createBoundedLineReader } from "../src/drivers/process-group.js";
import { collectTurnChangedFiles, collectTurnPatch, collectWorkspaceSnapshot, findUnexpectedChangedFiles } from "../src/git/inspector.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverExitResult, WorkerRunRequest } from "../src/types.js";

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-wave-b-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("bounded lines report actual clipping once, including at chunk and UTF-8 boundaries", () => {
  const lines: [string, boolean][] = [];
  const reader = createBoundedLineReader((line, truncated) => lines.push([line, truncated]), 4);
  reader.push("1234");
  reader.push("\n1234");
  reader.push("56");
  reader.push("78\nok\r\n");
  reader.push("123🙂");
  reader.flush();
  reader.push("last");
  reader.flush();
  assert.deepEqual(lines, [
    ["1234", false], ["1234...(line truncated)", true], ["ok", false],
    ["123...(line truncated)", true], ["last", false],
  ]);
});

test("only turn.completed signals completion and structured replies take priority over fallback text", () => {
  const parser = new JsonlStreamParser();
  parser.parseLine('{"type":"turn.started"}');
  assert.equal(parser.getSnapshot().turnCompleted, false);
  parser.parseLine('{"type":"future.notice","text":"initial fallback"}');
  parser.parseLine('{"type":"other.notice","message":"fallback reply"}');
  assert.equal(parser.getSnapshot().lastAgentMessage, "fallback reply");
  for (const type of ["agent_message", "assistant_message", "message"]) {
    parser.parseLine(JSON.stringify({ type: "item.completed", item: { type, text: type } }));
    const notice = parser.parseLine('{"type":"future.notice","message":"diagnostic"}');
    assert.equal(notice.kind, "unknown");
    assert.equal(notice.text, "diagnostic");
    assert.equal(parser.getSnapshot().lastAgentMessage, type);
  }
  parser.parseLine('{"type":"turn.failed","message":"failed"}');
  assert.equal(parser.getSnapshot().turnCompleted, false);
  parser.parseLine('{"type":"turn.completed"}');
  assert.equal(parser.getSnapshot().turnCompleted, true);
  assert.equal(parser.getSnapshot().turnFailed, true);
});

const mcpItem = { id: "call-1", type: "mcp_tool_call", server: "docs", tool: "lookup" };
const mcpEvents = [
  { type: "item.started", item: { ...mcpItem, status: "in_progress", arguments: { query: "a" } } },
  { type: "item.completed", item: { ...mcpItem, status: "completed", result: { content: [] }, error: null } },
  { type: "item.completed", item: { ...mcpItem, id: "call-2", status: "failed", error: { message: "unavailable" } } },
];

test("MCP lifecycle retains tool identity, outcome and diagnostics without recording a turn failure", () => {
  const parser = new JsonlStreamParser();
  const events = mcpEvents.map((raw) => parser.parseLine(JSON.stringify(raw)));
  assert.deepEqual(events.map(({ kind, itemId, tool, text, status }) => [kind, itemId, tool, text, status]), [
    ["mcp_tool_call", "call-1", "docs/lookup", undefined, "in_progress"],
    ["mcp_tool_call", "call-1", "docs/lookup", undefined, "completed"],
    ["mcp_tool_call", "call-2", "docs/lookup", "unavailable", "failed"],
  ]);
  assert.deepEqual(parser.getSnapshot().recentActivity, [
    "mcp: docs/lookup", "mcp: docs/lookup (ok)", "mcp failed: docs/lookup: unavailable",
  ]);
  for (const [item, label, outcome] of [
    [{ server: "docs", name: "search", error: "offline" }, "docs/search", "failed"],
    [{ name: "search", status: "completed" }, "search", "completed"],
    [{ server: "docs", status: "error" }, "docs", "failed"],
    [{}, "mcp_tool", "item.updated"],
  ] as const) {
    const event = parser.parseLine(JSON.stringify({ type: "item.updated", item: { type: "mcp_tool_call", ...item } }));
    assert.equal(event.tool, label);
    assert.equal(event.status, outcome);
  }
  assert.deepEqual(parser.getSnapshot().errors, []);
  assert.equal(parser.getSnapshot().turnFailed, false);
});

test("watch replays MCP calls in yellow and failures in red", async (t) => {
  const dir = tempDir(t);
  const config = loadConfig({ COMMANDCLAUDE_HOME: dir });
  const store = new RunStore(config.runsDir);
  const now = new Date().toISOString();
  store.createRun({
    job_id: "watch-mcp", kind: "send", worker: "claude", cwd: dir, status: "completed",
    permission_mode: "inherit", read_only: false, turn_number: 1, created_at: now, updated_at: now,
  }, "test");
  for (const event of mcpEvents) store.appendEventLine("watch-mcp", JSON.stringify(event));
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  t.after(() => {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else Reflect.deleteProperty(process.stdout, "isTTY");
  });
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await runWatch(config, "watch-mcp", undefined, { once: true }), 0);
  const lines = log.mock.calls.map((call) => call.arguments[0]);
  assert.deepEqual(lines.filter((line: string) => line.includes("[mcp]")), [
    "\x1b[33m[mcp] docs/lookup (in_progress)\x1b[0m",
    "\x1b[33m[mcp] docs/lookup (completed)\x1b[0m",
    "\x1b[31m[mcp] docs/lookup (failed): unavailable\x1b[0m",
  ]);
});

test("absolute allowed_paths use the repository root, including when the worker cwd is nested", (t) => {
  const root = tempDir(t);
  const outside = root + "-sibling/file";
  const files = ["packages/app/src/index", "shared/lib", "..metadata/file", "shared-old/lib", outside];
  const allowed = ["src", path.join(root, "shared"), path.join(root, "..metadata"), outside];
  assert.deepEqual(findUnexpectedChangedFiles(files, allowed, "packages/app", root), [outside, "shared-old/lib"].sort());
  assert.deepEqual(findUnexpectedChangedFiles(files, [root], "packages/app", root), [outside]);
  assert.deepEqual(findUnexpectedChangedFiles(files, [outside], "", root), [...files].sort());
  assert.deepEqual(findUnexpectedChangedFiles(files, [path.join(root, "shared")]), [...files].sort());
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function commit(cwd: string): void {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.name=test", "-c", "user.email=test@local", "-c", "commit.gpgsign=false", "commit", "-qm", "snapshot");
}

test("an unborn repo's first commit contributes its entire tree, and missing Git refs return their diagnostics", async (t) => {
  const dir = tempDir(t);
  git(dir, "init", "-q");
  const before = await collectWorkspaceSnapshot(dir);
  assert.equal(before.baseline, undefined);
  fs.mkdirSync(path.join(dir, "nested"));
  fs.writeFileSync(path.join(dir, "nested", "a\nb"), "first\n");
  fs.writeFileSync(path.join(dir, "other"), "second\n");
  commit(dir);
  fs.writeFileSync(path.join(dir, "new untracked"), "third\n");
  const after = await collectWorkspaceSnapshot(dir);
  const errors: string[] = [];
  assert.deepEqual(await collectTurnChangedFiles(before, after, errors), ["nested/a\nb", "new untracked", "other"]);
  assert.deepEqual(errors, []);
  const absent = "0".repeat(40);
  assert.equal(await collectTurnChangedFiles({ ...before, baseline: absent }, after, errors), undefined);
  assert.equal(await collectTurnChangedFiles(before, { ...after, head: absent }, errors), undefined);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /git diff .*0000/);
  assert.match(errors[1], /git ls-tree .*0000/);
});

test("tracked and untracked patches fit at the exact byte budget and truncate one byte below it", async (t) => {
  const dir = tempDir(t);
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "tracked"), "before\n");
  commit(dir);
  const head = git(dir, "rev-parse", "HEAD").trim();
  fs.appendFileSync(path.join(dir, "tracked"), "新🙂\n".repeat(10000));
  fs.writeFileSync(path.join(dir, "new"), "added\n");
  for (const files of [["tracked"], ["new"], ["tracked", "new"], ["tracked", "missing"]]) {
    const full = await collectTurnPatch(dir, head, files);
    assert.match(full, /diff --git/);
    assert.doesNotMatch(full, /truncated/);
    const bytes = Buffer.byteLength(full);
    assert.equal(await collectTurnPatch(dir, head, files, bytes), full);
    const short = await collectTurnPatch(dir, head, files, bytes - 1);
    assert.match(short, /truncated/);
    assert.ok(Buffer.byteLength(short) <= bytes - 1);
  }
});

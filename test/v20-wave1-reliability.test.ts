import { ClaudeExecDriver } from "../src/drivers/claude.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runGc, runWatch } from "../src/cli/watch.js";
import { loadConfig } from "../src/config.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { LINE_TRUNCATED_SUFFIX } from "../src/drivers/process-group.js";
import { JobManager } from "../src/jobs/manager.js";
import { formatContextPacket, parseReviewResult } from "../src/jobs/review.js";
import { BindingStore } from "../src/store/binding-store.js";
import { acquireFileLock, readProcessIdentity } from "../src/store/file-lock.js";
import { RunStore, type RunQuery } from "../src/store/run-store.js";
import type { DriverCallbacks, DriverExitResult, JobMeta, SessionBinding, WorkerHandle } from "../src/types.js";

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-wave1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ COMMANDCLAUDE_HOME: dir, COMMANDCLAUDE_WAIT_DIR: path.join(dir, "wait") });
  const store = new RunStore(config.runsDir);
  const created = new Date().toISOString();
  const meta: JobMeta = {
    job_id: "job", worker: "claude", kind: "send", cwd: dir, status: "completed",
    permission_mode: "inherit", turn_number: 1, read_only: false, conversation_id: "pair",
    created_at: created, updated_at: created,
  };
  return { dir, config, store, meta, bindings: new BindingStore(config.bindingsFile) };
}

test("Claude driver reports a forced drain when a descendant holds a pipe open", { timeout: 10000 }, async (t) => {
  const { dir } = fixture(t);
  const bin = path.join(dir, "pipe-holder");
  fs.writeFileSync(bin, [
    "#!/usr/bin/env node",
    'const { spawn } = require("node:child_process");',
    'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });',
    "child.unref();",
    'require("node:fs").writeSync(1, "early\\n");',
    "",
  ].join("\n"), { mode: 0o700 });
  for (const driver of [new ClaudeExecDriver(bin, 64)]) {
    const lines: string[] = [];
    let handle: WorkerHandle | undefined;
    t.after(() => handle?.forceKill?.());
    const result = await new Promise<DriverExitResult>((resolve) => {
      handle = driver.start({
        jobId: "drain", kind: "send", cwd: dir, prompt: "", permissionMode: "inherit", extraArgs: [],
      }, { onStdoutLine: (line) => lines.push(line), onStderrChunk() {}, onExit: resolve });
    });
    handle?.forceKill?.();
    handle = undefined;
    assert.equal(JSON.parse(lines[0]).kind, "warning");
    assert.equal(result.exitCode, 0, result.error);
    assert.equal(result.pipeDrainTimedOut, true);
  }
});

test("clipped JSONL keeps command identity and leaves raw reply fallbacks clean", () => {
  const parser = new JsonlStreamParser();
  const id = 'c"1';
  parser.parseLine(JSON.stringify({ type: "item.started", item: { type: "command_execution", id, command: "npm test" } }));
  const prefix = '{"type": "item.completed", "item": {"type": "command_execution", "id": ' +
    JSON.stringify(id) + ', "aggregated_output": "missing tail';
  const [event] = parser.push(prefix + LINE_TRUNCATED_SUFFIX + "\n");
  assert.equal(event.kind, "command");
  assert.equal(event.itemId, id);
  assert.equal(event.status, "completed");
  assert.equal(event.command, "(oversized output truncated)");
  for (const type of ["agent_message", "assistant_message"]) {
    assert.equal(parser.parseTruncatedLine('{"type":"item.completed","item":{"type":"' + type + '","text":"missing').kind, "warning");
  }
  assert.equal(parser.parseTruncatedLine('{"type":"unknown","text":"missing').kind, "warning");
  const snapshot = parser.getSnapshot();
  assert.equal(snapshot.oversizedAgentMessageTruncated, true);
  assert.deepEqual(snapshot.warnings, ["oversized_jsonl_line_truncated"]);
  assert.equal(snapshot.rawTailLines.length, 1);
  assert.equal(snapshot.lastAgentMessage, undefined);
});

test("reasoning is private to reasoning artifacts and signals both retention limits", () => {
  const parser = new JsonlStreamParser();
  const reason = (id: string, text: string) => parser.parseLine(JSON.stringify({
    type: "item.completed", item: { type: "reasoning", id, text },
  }));
  for (let i = 0; i < 500; i++) reason(String(i), "private block " + i);
  const full = parser.getSnapshot();
  assert.equal(full.reasoningBlocks.length, 500);
  assert.equal(full.reasoningTruncated, false);
  assert.deepEqual(new Set(full.recentActivity), new Set(["thinking"]));
  assert.deepEqual(full.rawTailLines, []);
  reason("500", "private block 500");
  assert.equal(parser.getSnapshot().reasoningTruncated, true);
  assert.equal(parser.getSnapshot().reasoningBlocks[0], "private block 1");
  reason("large", "x" + "🙂".repeat(512 * 1024));
  const { reasoningBlocks } = parser.getSnapshot();
  assert.deepEqual(reasoningBlocks, ["x" + "🙂".repeat(512 * 1024 - 1)]);
  assert.equal(Buffer.byteLength(reasoningBlocks[0]), 2 * 1024 * 1024 - 3);
});

test("strict bindings retain the Git head and GC refuses corrupt or unreadable bindings", (t) => {
  const { config, store, meta, bindings } = fixture(t);
  const row: SessionBinding = {
    conversation_id: "pair", worker: "claude", session_id: "paired", cwd: meta.cwd, turn_count: 1,
    last_job_id: meta.job_id, last_git_head: "abc", created_at: meta.created_at, updated_at: meta.created_at,
  };
  assert.deepEqual(bindings.listStrict(), []);
  bindings.set(row);
  assert.deepEqual(bindings.listStrict(), [row]);
  assert.equal(bindings.get("pair")?.last_git_head, "abc");
  store.createRun(meta, "bound");
  const errors: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => errors.push(args.join(" ")));
  for (const invalid of ["{broken", "[]", JSON.stringify({ pair: row, other: {} })]) {
    fs.writeFileSync(bindings.filePath, invalid);
    assert.throws(() => bindings.listStrict());
    assert.equal(runGc(config, { keep: 0 }), 1);
    assert.ok(fs.existsSync(store.runDir(meta.job_id)));
  }
  assert.deepEqual(bindings.list(), [row]);
  fs.unlinkSync(bindings.filePath);
  fs.mkdirSync(bindings.filePath);
  assert.throws(() => bindings.listStrict());
  assert.equal(runGc(config, { keep: 0 }), 1);
  assert.ok(fs.existsSync(store.runDir(meta.job_id)));
  assert.equal(errors.filter((line) => line.includes("GC refused to delete runs")).length, 4);
});

test("binding writes remove staging files on write and rename failure", (t) => {
  const { dir, meta, bindings } = fixture(t);
  const row: SessionBinding = {
    conversation_id: "pair", worker: "claude", session_id: "paired", cwd: dir, turn_count: 1,
    last_job_id: meta.job_id, created_at: meta.created_at, updated_at: meta.created_at,
  };
  bindings.set(row);
  const write = fs.writeFileSync;
  const writeMock = t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string, options?: fs.WriteFileOptions) => {
    if (typeof file === "string" && path.basename(file).startsWith(".bindings.json.")) {
      write(file, "{partial");
      throw new Error("binding write failed");
    }
    write(file, data, options);
  });
  assert.throws(() => bindings.set({ ...row, turn_count: 2 }), /binding write failed/);
  assert.equal(fs.readdirSync(dir).some((name) => name.endsWith(".tmp")), false);
  writeMock.mock.restore();
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === bindings.filePath) throw new Error("binding rename failed");
    rename(from, to);
  });
  assert.throws(() => bindings.set({ ...row, turn_count: 2 }), /binding rename failed/);
  assert.deepEqual(fs.readdirSync(dir), ["bindings.json"]);
  assert.deepEqual(bindings.listStrict(), [row]);
});

test("contenders cannot acquire inside either stale-lock rename window", (t) => {
  const { dir } = fixture(t);
  const file = path.join(dir, "slot.lock");
  const guard = file + ".reclaim";
  fs.writeFileSync(file, '{"pid":2147483647,"token":"dead-lock"}');
  fs.writeFileSync(guard, '{"pid":2147483647,"token":"dead-guard"}');
  const rename = fs.renameSync;
  const attempted = new Set<fs.PathLike>();
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if ((from === file || from === guard) && !attempted.has(from)) {
      attempted.add(from);
      assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
    }
  });
  const lock = acquireFileLock(file, 0);
  assert.deepEqual(attempted, new Set([guard, file]));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).token, lock.token);
  assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
  lock.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a replacement owner moved during reclamation is restored", (t) => {
  const { dir } = fixture(t);
  const file = path.join(dir, "slot.lock");
  const replacement = path.join(dir, "replacement");
  const live = { pid: process.pid, pid_identity: readProcessIdentity(process.pid), token: "live" };
  fs.writeFileSync(file, '{"pid":2147483647,"token":"dead"}');
  fs.writeFileSync(replacement, JSON.stringify(live));
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (from === file && fs.existsSync(replacement)) rename(replacement, file);
    rename(from, to);
  });
  assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(live));
  assert.deepEqual(fs.readdirSync(dir), ["slot.lock"]);
});

test("a review verdict must be standalone or a closed trailing top-level JSON fence", () => {
  const tick = String.fromCharCode(96);
  const json = '{"verdict":"APPROVE","findings":[]}';
  const inner = tick.repeat(3) + "json\n" + json + "\n" + tick.repeat(3);
  const nested = tick.repeat(4) + "markdown\n" + inner;
  assert.equal(parseReviewResult(nested).verdict, "INCOMPLETE");
  assert.equal(parseReviewResult(nested + "\n" + tick.repeat(4)).verdict, "INCOMPLETE");
  assert.equal(parseReviewResult("~~~~text\n" + inner + "\n~~~~").verdict, "INCOMPLETE");
  assert.equal(parseReviewResult("text\n~~~JSON\n" + json + "\n~~~~\n \t").verdict, "APPROVE");
  assert.equal(parseReviewResult(inner + "\nMore text").verdict, "INCOMPLETE");
  assert.equal(parseReviewResult(json).verdict, "APPROVE");
});

test("context clipping preserves constraints and commands before optional whole items", () => {
  const packet = {
    goal: "🙂".repeat(18000), decisions: ["short decision", "d".repeat(33000)],
    constraints: ["keep the local toolchain", "use the actual workspace"],
    files: ["src/app.ts"], verify_commands: ["npm test"],
  };
  const output = formatContextPacket(packet);
  assert.ok(output.length <= 32000);
  assert.match(output, /Constraints:\n- keep the local toolchain\n- use the actual workspace/);
  assert.match(output, /Verify commands:\n- npm test/);
  assert.match(output, /Decisions:\n- short decision/);
  assert.match(output, /Files:\n- src\/app.ts/);
  assert.match(output, /context handoff truncated/);
  assert.doesNotMatch(output, /Goal:|dddd/);
  for (const budget of [0, 1, 18, 30, 60, 100]) {
    const preview = formatContextPacket(packet, budget);
    assert.ok(preview.length <= budget);
    assert.equal(preview, Buffer.from(preview, "utf8").toString("utf8"));
  }
});

test("watch --once retries a run whose metadata appeared during the scan", { timeout: 5000 }, async (t) => {
  const { config, store, meta } = fixture(t);
  fs.mkdirSync(store.runDir(meta.job_id), { recursive: true });
  const query = RunStore.prototype.queryRuns;
  let scans = 0;
  t.mock.method(RunStore.prototype, "queryRuns", function (this: RunStore, options?: RunQuery) {
    const runs = query.call(this, options);
    if (++scans === 2) store.writeMeta(meta);
    return runs;
  });
  const watcher = new EventEmitter() as fs.FSWatcher;
  watcher.close = () => {};
  t.mock.method(fs, "watch", () => watcher);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  const listeners = process.listenerCount("SIGINT");
  t.after(() => { if (process.listenerCount("SIGINT") > listeners) process.emit("SIGINT"); });
  assert.equal(await runWatch(config, undefined, undefined, { once: true, conversationId: "pair", pollIntervalMs: 5 }), 0);
  assert.ok(scans >= 3);
  assert.match(lines.join("\n"), /Watching job job[\s\S]*\[completed\]/);
});

test("watch counts down at the requested threshold and clips reasoning safely", async (t) => {
  const { config, store, meta } = fixture(t);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  const createdAt = (remaining: number) => new Date(now - (600 - remaining) * 1000).toISOString();
  store.createRun({ ...meta, status: "running", owner_pid: process.pid, timeout_seconds: 600,
    created_at: createdAt(120), last_activity_at: new Date(now - 600000).toISOString() }, "check");
  store.appendEventLine(meta.job_id, JSON.stringify({
    type: "item.completed", item: { type: "reasoning", text: "x".repeat(219) + "🙂tail" },
  }));
  for (const [remaining, idle, expected] of [[120, 600, "2m"], [119, 599, "119s"], [121, 599, ""]] as const) {
    store.writeMeta({ ...store.getMeta(meta.job_id)!, created_at: createdAt(remaining),
      last_activity_at: new Date(now - idle * 1000).toISOString() });
    const watching = runWatch(config, meta.job_id);
    process.emit("SIGINT");
    assert.equal(await watching, 0);
    const label = lines.find((line) => line.startsWith("[activity]"))!;
    assert.ok(label);
    assert.equal(label.includes("possible stall"), idle >= 600);
    assert.equal(label.includes("timeout in"), Boolean(expected));
    if (expected) assert.ok(label.endsWith("timeout in " + expected));
    assert.ok(lines.includes("[thinking] " + "x".repeat(219)));
    lines.length = 0;
  }
});

test("hooks scope inspections and only restore waits with a live heartbeat", (t) => {
  const { config, store, meta } = fixture(t);
  const input = { conversationId: "pair", toolCall: { name: "call_mcp_tool", args: {
    ServerName: "commandclaude", ToolName: "worker_inspect",
    Arguments: JSON.stringify({ job_id: "job", section: "prompt", conversation_id: "other" }),
  } } };
  const inject = spawnSync(process.execPath, ["plugin/hooks/inject-conversation.mjs"], { input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(inject.status, 0, inject.stderr);
  assert.deepEqual(JSON.parse(inject.stdout), { decision: "allow", overwrite: {
    Arguments: { job_id: "job", section: "prompt", conversation_id: "pair" },
  } });

  store.createRun({ ...meta, status: "running" }, "check");
  const waitDir = config.waitDir!;
  fs.mkdirSync(path.join(waitDir, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(waitDir, "wait.mjs"), "");
  const wait = path.join(waitDir, "jobs", "job.json");
  const heartbeat = "supervisor-12345.hb";
  const notice = () => {
    const hook = spawnSync(process.execPath, ["plugin/hooks/session-start.mjs"], {
      input: '{"conversationId":"pair"}', encoding: "utf8",
      env: { ...process.env, COMMANDCLAUDE_RUNS_DIR: config.runsDir, COMMANDCLAUDE_BINDINGS_FILE: config.bindingsFile,
        COMMANDCLAUDE_WAIT_DIR: waitDir },
    });
    assert.equal(hook.status, 0, hook.stderr);
    return JSON.parse(hook.stdout).injectSteps[0].systemMessage.systemMessage as string;
  };
  const running = { job_id: "job", status: "running", heartbeat_file: heartbeat };
  fs.writeFileSync(wait, JSON.stringify(running));
  assert.match(notice(), /worker_wait\(job_id="job"\)/);
  const file = path.join(waitDir, heartbeat);
  fs.writeFileSync(file, "");
  const stale = new Date(Date.now() - 2000);
  fs.utimesSync(file, stale, stale);
  assert.match(notice(), /await_command/);
  fs.writeFileSync(wait, JSON.stringify({ ...running, heartbeat_ttl_ms: 1000 }));
  assert.match(notice(), /worker_wait\(job_id="job"\)/);
  fs.writeFileSync(wait, JSON.stringify({ ...running, status: "completed" }));
  assert.match(notice(), /worker_wait\(job_id="job"\)/);
  store.writeLastMessage(meta.job_id, "done");
  assert.match(notice(), /Last reply file:/);
  assert.doesNotMatch(notice(), /await_command/);
});

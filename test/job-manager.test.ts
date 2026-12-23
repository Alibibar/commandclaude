import { finishTurn } from "./finish-turn.js";
import { ClaudeExecDriver } from "../src/drivers/claude.js";
import type { WorkerDriver as TestDriver } from "../src/types.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { AppConfig, DriverCallbacks, WorkerDriver, WorkerRunRequest } from "../src/types.js";

function createMockClaudeScript(dir: string): string {
  const scriptPath = path.join(dir, "mock-claude.mjs");
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", async () => {
  input = JSON.parse(input).message.content.at(-1).text;
  const isResume = args.includes("--resume");
  const sessionId = isResume ? args[args.indexOf("--resume")+1] : "sess-mock-" + process.pid + "-" + Math.random().toString(16).slice(2, 6);
  console.log(JSON.stringify({ type: "system", subtype:"init", session_id: sessionId }));
  console.log(JSON.stringify({ type:"system",subtype:"status" }));

  if (input.includes("[SLOW]")) {
    await new Promise((r) => setTimeout(r, 1200));
  }
  if (input.includes("[SLEEP_FOREVER]")) {
    setInterval(() => {}, 1000);
    return;
  }
  if (input.includes("[IGNORE_SIGTERM]")) {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }

  console.log(JSON.stringify({
    type:"assistant", message:{content:[{type:"text",text:(isResume ? "RESUMED:" : "NEW:") + input.trim()}]}
  }));
  console.log(JSON.stringify({
    type:"result",subtype:"success",
    usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 5 }
  }));
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function makeConfig(mockBin: string, runsDir: string, bindingsFile: string): AppConfig {
  return {
    claudeBin: mockBin,
    runsDir,
    bindingsFile,
    maxLogBytes: 10 * 1024 * 1024,

    defaultPermissionMode: "inherit",

    detachJobs: false,
    extraArgs: [],
    defaultWaitSeconds: 5,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultIdleTimeoutSeconds: 0,
  };
}

function setupManager(tmpDir: string): {
  manager: JobManager;
  store: RunStore;
  bindingStore: BindingStore;
  backend: TestDriver;
  repoDir: string;
  config: AppConfig;
} {
  const mockBin = createMockClaudeScript(tmpDir);
  const runsDir = path.join(tmpDir, "runs");
  const bindingsFile = path.join(tmpDir, "bindings.json");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const config = makeConfig(mockBin, runsDir, bindingsFile);
  const store = new RunStore(runsDir, config.maxLogBytes);
  const bindingStore = new BindingStore(bindingsFile);
  const backend = new ClaudeExecDriver(mockBin);
  const manager = new JobManager(config, store, bindingStore, backend);
  return { manager, store, bindingStore, backend, repoDir, config };
}

function setupCustomManager(
  tmpDir: string,
  driver: WorkerDriver,
  maxLogBytes = 4096,
): {
  manager: JobManager;
  store: RunStore;
  bindingStore: BindingStore;
  backend: TestDriver;
  config: AppConfig;
} {
  const config = {
    ...makeConfig("unused", path.join(tmpDir, "runs"), path.join(tmpDir, "bindings.json")),

    maxLogBytes,
  };
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindingStore = new BindingStore(config.bindingsFile);
  const backend = driver;
  return {
    config,
    store,
    bindingStore,
    backend,
    manager: new JobManager(config, store, bindingStore, backend),
  };
}

function completingDriver(overrides: Partial<WorkerDriver> = {}): WorkerDriver {
  return {
    name: "custom",

    checkHealth: async () => ({ ok: true, worker: "custom" }),
    takeoverCommand: (id) => `custom attach ${id}`,
    start: (_req, cb) => {
      queueMicrotask(() => {
        cb.onStdoutLine('{"type":"thread.started","thread_id":"custom-session"}');
        finishTurn(cb, { exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel: () => {} };
    },
    ...overrides,
  };
}

test("JobManager 1:1 paired lifecycle persists across turns, restarts (agy -c), new_session, and worker_session", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-paired-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, store, bindingStore, backend, repoDir, config } = setupManager(tmpDir);

  // Turn 1 in conv-A creates a fresh session and binds it 1:1.
  const t1 = await manager.send({
    conversationId: "conv-A",
    message: "build module A",
    cwd: repoDir,
  });
  assert.equal(t1.status, "completed");
  assert.equal(t1.turn_number, 1);
  assert.equal(t1.resumed_session, false);
  assert.equal(t1.last_message, "NEW:build module A");
  assert.ok(t1.session_id);
  assert.ok(fs.existsSync(store.artifactPath(t1.job_id, "meta.json")));

  // Turns 2..5 auto-resume the exact same paired session without a 3-round block.
  let current = t1;
  for (let turn = 2; turn <= 5; turn++) {
    const activeMgr =
      turn === 4
        ? new JobManager(config, new RunStore(config.runsDir), new BindingStore(config.bindingsFile), backend)
        : manager;
    current = await activeMgr.send({
      conversationId: "conv-A",
      message: `turn ${turn}`,
      cwd: repoDir,
    });
    assert.equal(current.status, "completed");
    assert.equal(current.turn_number, turn);
    assert.equal(current.resumed_session, true);
    assert.equal(current.session_id, t1.session_id);
    assert.equal(current.last_message, `RESUMED:turn ${turn}`);
  }

  // Separate conversation conv-B gets its own independent Claude session (1:1 per conversation).
  const repoB = path.join(tmpDir, "repoB");
  fs.mkdirSync(repoB);
  const convB = await manager.send({
    conversationId: "conv-B",
    message: "other topic",
    cwd: repoB,
  });
  assert.equal(convB.resumed_session, false);
  assert.notEqual(convB.session_id, t1.session_id);

  // new_session=true starts a fresh session and updates the binding for conv-A.
  const fresh = await manager.send({
    conversationId: "conv-A",
    message: "start clean",
    cwd: repoDir,
    newSession: true,
  });
  assert.equal(fresh.resumed_session, false);
  assert.equal(fresh.turn_number, 1);
  assert.notEqual(fresh.session_id, t1.session_id);
  assert.equal(bindingStore.get("conv-A")?.session_id, fresh.session_id);

  // worker_session get/reset/bind/list
  const got = manager.session({ action: "get", conversationId: "conv-A" });
  assert.equal(got.bound, true);
  assert.equal(manager.session({ action: "list" }).bindings && (manager.session({ action: "list" }).bindings as unknown[]).length, 2);

  const resetRes = manager.session({ action: "reset", conversationId: "conv-A" });
  assert.equal(resetRes.reset, true);
  assert.equal(bindingStore.get("conv-A"), undefined);

  manager.session({
    action: "bind",
    conversationId: "conv-A",
    sessionId: "adopted-sess-99",
    cwd: repoDir,
  });
  const afterBind = await manager.send({
    conversationId: "conv-A",
    message: "continue adopted",
    cwd: repoDir,
  });
  assert.equal(afterBind.resumed_session, true);
  assert.equal(afterBind.session_id, "adopted-sess-99");
  assert.equal(afterBind.last_message, "RESUMED:continue adopted");
});

test("JobManager injects Workspace sync note only when git fingerprint drifts between paired turns", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-drift-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, repoDir } = setupManager(tmpDir);

  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  await manager.send({
    conversationId: "conv-drift",
    message: "turn 1",
    cwd: repoDir,
  });

  // No changes -> no sync note injected.
  const t2 = await manager.send({
    conversationId: "conv-drift",
    message: "turn 2",
    cwd: repoDir,
  });
  assert.equal(t2.last_message, "RESUMED:turn 2");

  // External edit by user or Antigravity -> drift note injected on turn 3.
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 2;\n");
  const t3 = await manager.send({
    conversationId: "conv-drift",
    message: "turn 3",
    cwd: repoDir,
  });
  assert.match(t3.last_message ?? "", /^RESUMED:\[Workspace sync note:.*app\.ts/);
  assert.match(t3.last_message ?? "", /turn 3$/);
});

test("JobManager worker_review reuses paired session by default and isolates fresh_session=true", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-review-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, bindingStore, repoDir } = setupManager(tmpDir);

  const t1 = await manager.send({
    conversationId: "conv-rev",
    message: "write code",
    cwd: repoDir,
  });

  const pairedReview = await manager.review({
    conversationId: "conv-rev",
    cwd: repoDir,
  });
  assert.equal(pairedReview.status, "completed");
  assert.equal(pairedReview.resumed_session, true);
  assert.equal(pairedReview.session_id, t1.session_id);
  // Read-only review must not increment send turn_count or overwrite session binding.
  assert.equal(bindingStore.get("conv-rev")?.turn_count, 1);

  const coldReview = await manager.review({
    conversationId: "conv-rev",
    cwd: repoDir,
    freshSession: true,
  });
  assert.equal(coldReview.status, "completed");
  assert.equal(coldReview.resumed_session, false);
  assert.notEqual(coldReview.session_id, t1.session_id);
  assert.equal(bindingStore.get("conv-rev")?.session_id, t1.session_id);
});

for (const stream of ["events", "stderr"] as const) {
  test(`JobManager persists and surfaces ${stream} truncation once while continuing to parse output`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cc-jm-cap-${stream}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let callbacks!: DriverCallbacks;
    const driver = completingDriver({
      start: (_req, cb) => {
        callbacks = cb;
        return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
      },
    });
    const { manager, store, bindingStore, config, backend } = setupCustomManager(dir, driver, 256);
    t.after(() => manager.shutdown(50));
    let flaggedWrites = 0;
    const writeMeta = store.writeMeta.bind(store);
    store.writeMeta = (meta) => { if (meta.logs_truncated) flaggedWrites++; writeMeta(meta); };
    const initial = await manager.send({ cwd: dir, message: "noisy output", waitSeconds: 0 });
    callbacks.onStdoutLine('{"type":"thread.started","thread_id":"session"}');
    for (let i = 0; i < 5; i++) {
      if (stream === "events") callbacks.onStdoutLine(JSON.stringify({ text: "x".repeat(1024) }));
      else callbacks.onStderrChunk("é".repeat(1024));
    }
    assert.equal(flaggedWrites, 1);
    assert.equal(store.getMeta(initial.job_id)?.logs_truncated, true);
    const running = manager.status(initial.job_id);
    assert.ok("logs_truncated" in running);
    assert.equal(running.logs_truncated, true);
    assert.equal((await manager.wait(initial.job_id, 0)).logs_truncated, true);

    callbacks.onStdoutLine(JSON.stringify({ type: "item.completed", item: {
      type: "agent_message", text: "final message after the log cap",
    } }));
    assert.equal(flaggedWrites, 1);
    finishTurn(callbacks, { exitCode: 0, signal: null });
    const finished = await manager.wait(initial.job_id, 5);
    assert.equal(finished.status, "completed");
    assert.equal(finished.logs_truncated, true);
    assert.equal(finished.last_message, "final message after the log cap");
    assert.equal(store.getSummary(initial.job_id)?.logs_truncated, true);
    const restarted = new JobManager(
      config,
      new RunStore(config.runsDir, config.maxLogBytes),
      bindingStore,
      backend,
    );
    assert.equal((await restarted.wait(initial.job_id)).logs_truncated, true);
    fs.rmSync(store.artifactPath(initial.job_id, "summary.json"));
    assert.equal((await restarted.wait(initial.job_id)).logs_truncated, true);
  });
}

test("JobManager enforces serial execution, Auto-Async wait, and cancel", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-async-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, repoDir } = setupManager(tmpDir);

  const running = await manager.send({
    conversationId: "conv-serial",
    message: "[SLOW] heavy task",
    cwd: repoDir,
    waitSeconds: 0,
  });
  assert.equal(running.status, "running");

  // Serial guard blocks concurrent send/review while turn is active.
  await assert.rejects(
    () => manager.send({ conversationId: "conv-serial", message: "second", cwd: repoDir }),
    /already has an active turn running/,
  );
  await assert.rejects(
    () => manager.review({ conversationId: "conv-serial", cwd: repoDir }),
    /already has an active turn running/,
  );

  // wait() can infer job from conversationId.
  const finished = await manager.wait(undefined, 5, "conv-serial");
  assert.equal(finished.status, "completed");
  assert.equal(finished.last_message, "NEW:[SLOW] heavy task");

  // cancel() can infer active job from conversationId.
  const stuck = await manager.send({
    conversationId: "conv-serial",
    message: "[SLEEP_FOREVER]",
    cwd: repoDir,
    waitSeconds: 0,
  });
  assert.equal(stuck.status, "running");
  const cancelled = await manager.cancel(undefined, "conv-serial");
  assert.equal(cancelled.status, "cancelled");
});

test("JobManager handles finalization I/O errors and synchronous spawn rollback without lock leaks", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-err-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, store, repoDir } = setupManager(tmpDir);

  let unhandled: unknown;
  const onUnhandled = (err: unknown) => { unhandled = err; };
  process.on("unhandledRejection", onUnhandled);
  const origWriteSummary = store.writeSummary.bind(store);
  store.writeSummary = () => { throw new Error("simulated ENOSPC"); };

  try {
    const brief = await manager.send({
      conversationId: "conv-err",
      message: "write fails at summary",
      cwd: repoDir,
      waitSeconds: 5,
    });
    assert.equal(brief.status, "completed");
    assert.match(brief.error ?? "", /simulated ENOSPC/);
    assert.equal(unhandled, undefined);
  } finally {
    store.writeSummary = origWriteSummary;
    process.off("unhandledRejection", onUnhandled);
  }

  await assert.rejects(
    () => manager.send({ conversationId: "conv-err", message: "bad arg", cwd: repoDir, extraArgs: ["\0"] }),
    /null bytes/,
  );

  const next = await manager.send({
    conversationId: "conv-err",
    message: "recovered cleanly",
    cwd: repoDir,
  });
  assert.equal(next.status, "completed");
});

test("JobManager shutdown escalates to SIGKILL for SIGTERM-ignoring workers and cancel->shutdown orphans", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-shutdown-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, repoDir } = setupManager(tmpDir);

  const stubborn = await manager.send({
    message: "[IGNORE_SIGTERM]",
    cwd: repoDir,
    waitSeconds: 0,
  });
  assert.equal(stubborn.status, "running");
  await manager.shutdown(400);
  const status = manager.status(stubborn.job_id);
  assert.ok("status" in status);
  assert.equal(status.status, "cancelled");

  // Also test cancel -> immediate shutdown escalation.
  const runsDir = path.join(tmpDir, "runs2");
  const config = makeConfig("mock", runsDir, path.join(tmpDir, "bindings2.json"));
  const backend = {} as TestDriver;
  let forceKillCalls = 0;
  Object.assign(backend, <TestDriver>{
    name: "claude",

    takeoverCommand: (id) => `claude --resume ${id}`,
    checkHealth: async () => ({ ok: true, worker: "claude" }),
    start: (_req, cb) => ({
      pid: 999999,
      cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }),
      forceKill: () => { forceKillCalls++; },
    }),
  });
  const mgr2 = new JobManager(config, new RunStore(runsDir), new BindingStore(config.bindingsFile), backend);
  const job2 = await mgr2.send({ message: "cancel then shutdown", cwd: repoDir, waitSeconds: 0 });
  await mgr2.cancel(job2.job_id);
  await mgr2.shutdown(200);
  assert.equal(forceKillCalls, 1);
});

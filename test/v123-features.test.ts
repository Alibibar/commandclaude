import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DEFAULT_EXECUTOR_CHARTER, loadConfig } from "../src/config.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { JobManager, projectBriefForMcp } from "../src/jobs/manager.js";
import { WaitBridge } from "../src/jobs/wait-bridge.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, JobMeta, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-v123-"));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    COMMANDCLAUDE_HOME: dir,
    COMMANDCLAUDE_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCLAUDE_DEFAULT_WAIT_SECONDS: "0",
  });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const callbacks = new Map<string, DriverCallbacks>();
  const requests: WorkerRunRequest[] = [];
  const driver: WorkerDriver = {
    name: "claude",

    checkHealth: async () => ({ ok: true, worker: "claude" }),
    takeoverCommand: (id) => `claude --resume ${id}`,
    start(req, cb) {
      requests.push(req);
      callbacks.set(req.jobId, cb);
      cb.onSpawned?.(undefined);
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    },
  };
  const backend = driver;
  const manager = new JobManager(config, store, bindings, backend);
  t.after(async () => {
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, cwd, config, store, bindings, backend, manager, callbacks, requests,
    emit(job: JobBrief, event: unknown) { callbacks.get(job.job_id)!.onStdoutLine(JSON.stringify(event)); },
    status(job: JobBrief) { return manager.status(job.job_id) as JobBrief; },
    async finish(job: JobBrief, exitCode = 0) {
      callbacks.get(job.job_id)!.onExit({ exitCode, signal: null });
      return manager.wait(job.job_id, 3);
    },
  };
}

test("wait.mjs heartbeats show exact idle seconds, reject non-string timestamps, and never leak reasoning", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const bridge = new WaitBridge(f.config.waitDir);
  t.after(() => bridge.close());

  const baseMs = 1_760_000_000_000;
  const running: JobMeta = {
    job_id: "hb-idle",
    cwd: f.cwd,
    worker: "claude",
    kind: "send",
    status: "running",
    permission_mode: "inherit",
    turn_number: 1,
    read_only: false,
    created_at: new Date(baseMs).toISOString(),
    updated_at: new Date(baseMs).toISOString(),
    last_activity_at: new Date(baseMs).toISOString(),
    phase: "reconnecting",
    current_activity: "reconnecting",
  };
  bridge.writeRunning(running);
  const recordFile = path.join(f.config.waitDir!, "jobs", `${running.job_id}.json`);
  let record: Record<string, unknown> = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  const publish = (patch: Record<string, unknown>) => {
    record = { ...record, ...patch };
    const tmp = `${recordFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, recordFile);
  };

  const clockFile = path.join(f.dir, "clock");
  const preload = path.join(f.dir, "clock.mjs");
  fs.writeFileSync(clockFile, "0");
  fs.writeFileSync(preload, `import fs from "node:fs";
const stat = fs.statSync;
const base = ${baseMs};
const offset = () => Number(fs.readFileSync(process.env.CC_CLOCK, "utf8"));
Date.now = () => base + offset();
fs.statSync = (...args) => { const result = stat(...args); if (String(args[0]).endsWith(".hb")) result.mtimeMs = base + offset(); return result; };
`);

  const child = spawn(process.execPath, ["--import", preload, path.join(f.config.waitDir!, "wait.mjs"), running.job_id], {
    env: { ...process.env, CC_CLOCK: clockFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const closed = once(child, "close");
  const lines = () => stderr.trim().split("\n").filter(Boolean);
  const until = async (count: number) => {
    for (let i = 0; i < 100 && lines().length < count; i++) await delay(20);
    assert.equal(lines().length, count, stderr);
  };
  const advance = async (ms: number, count: number) => {
    fs.writeFileSync(clockFile, String(ms));
    await until(count);
  };

  await until(1);
  assert.equal(lines()[0], "[commandclaude] 0s phase=reconnecting reconnecting");

  publish({ phase: "thinking", current_activity: "thinking" });
  await advance(61_000, 2);
  assert.equal(lines()[1], "[commandclaude] 61s phase=thinking thinking");

  // Active thinking: last_activity_at refreshed 4s before heartbeat -> exact idle 4s.
  publish({ last_activity_at: new Date(baseMs + 118_000).toISOString() });
  await advance(122_000, 3);
  assert.equal(lines()[2], "[hb] 122s thinking (idle 4s)");

  // Silent thinking: no refresh for 182s -> exact idle 182s, no stall warning before 600s.
  await advance(300_000, 4);
  assert.equal(lines()[3], "[hb] 300s thinking (idle 182s)");

  // Non-string last_activity_at (number 0 or string[]) must NOT coerce via Date.parse.
  publish({ last_activity_at: 0 });
  await advance(361_000, 5);
  assert.equal(lines()[4], "[hb] 361s thinking");

  publish({ last_activity_at: [new Date(baseMs + 420_000).toISOString()] });
  await advance(422_000, 6);
  assert.equal(lines()[5], "[hb] 422s thinking");

  bridge.writeTerminal({
    ...running,
    status: "completed",
    duration_ms: 422_000,
    watch_command: "watch",
    artifacts_dir: f.dir,
    last_message: "ok",
  });
  assert.equal((await closed)[0], 0);
});

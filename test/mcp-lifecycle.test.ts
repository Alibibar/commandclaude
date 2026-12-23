import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isProcessAlive } from "../src/store/file-lock.js";

test("MCP resumes with workspace-write and stdin EOF shuts down its worker without stdout pollution", { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-mcp-eof-"));
  const worker = path.join(dir, "worker.mjs");
  fs.writeFileSync(worker, `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const session = args.includes("--resume") ? args[args.indexOf("--resume")+1] : "paired-session";
  console.log(JSON.stringify({ type: "system", subtype:"init", session_id: session }));
  if (input.includes("[WAIT]")) { setInterval(() => {}, 1000); return; }
  console.log(JSON.stringify({ type:"assistant", message:{content:[{type:"text",text:JSON.stringify(args)}]} }));
  console.log(JSON.stringify({ type:"result",subtype:"success" }));
});
`, { mode: 0o755 });
  const child = spawn(process.execPath, [path.resolve("dist/index.js"), "mcp"], {
    env: { ...process.env, COMMANDCLAUDE_HOME: dir, COMMANDCLAUDE_RUNS_DIR: path.join(dir, "runs"),
      COMMANDCLAUDE_BINDINGS_FILE: path.join(dir, "bindings.json"),  COMMANDCLAUDE_CLAUDE_BIN: worker,

      COMMANDCLAUDE_DETACH_JOBS: "false" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let workerPid: number | undefined;
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (workerPid && isProcessAlive(workerPid)) {
      try { process.kill(-workerPid, "SIGKILL"); } catch { /* Already exited. */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let id = 0;
  let buffer = "";
  let stderr = "";
  const invalidLines: string[] = [];
  const pending = new Map<number, (response: any) => void>();
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const response = JSON.parse(line);
        if (typeof response.id === "number") { pending.get(response.id)?.(response); pending.delete(response.id); }
      } catch { invalidLines.push(line); }
    }
  });
  const rpc = (method: string, params: unknown) => new Promise<any>((resolve) => {
    const requestId = ++id;
    pending.set(requestId, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await rpc("tools/call", { name, arguments: args });
    assert.equal(response.error, undefined);
    assert.notEqual(response.result.isError, true, response.result.content[0].text);
    return JSON.parse(response.result.content[0].text);
  };
  const initialized = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "eof-test", version: "0.3.0" } });
  assert.equal(initialized.error, undefined);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const first = await call("worker_send", { cwd: dir, conversation_id: "pair", message: "read", permission_mode: "read-only", wait_seconds: 8 });
  assert.ok(JSON.parse(first.last_message).includes('dontAsk'));
  const second = await call("worker_send", { cwd: dir, conversation_id: "pair", message: "edit", permission_mode: "workspace-write", wait_seconds: 8 });
  const args: string[] = JSON.parse(second.last_message);
  assert.equal(second.session_id, first.session_id);
  assert.ok(args.includes("--resume"));
  assert.ok(args.includes('acceptEdits'));
  assert.ok(args.includes('-p'));
  const running = await call("worker_send", { cwd: dir, conversation_id: "pair", message: "[WAIT]", permission_mode: "workspace-write", wait_seconds: 0 });
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "runs", running.job_id, "meta.json"), "utf8"));
  workerPid = meta.pid;
  assert.ok(workerPid && isProcessAlive(workerPid));
  const closed = once(child, "close");
  child.stdin.end();
  const [code] = await closed;
  assert.equal(code, 0, stderr);
  assert.equal(isProcessAlive(workerPid), false);
  assert.deepEqual(invalidLines, []);
  assert.equal(buffer, "");
  const final = JSON.parse(fs.readFileSync(path.join(dir, "runs", running.job_id, "meta.json"), "utf8"));
  assert.equal(final.status, "cancelled");
});

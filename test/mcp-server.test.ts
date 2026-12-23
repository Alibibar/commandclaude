import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function createMockClaude(dir: string): string {
  const scriptPath = path.join(dir, "mock-claude.mjs");
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  input = JSON.parse(input).message.content.at(-1).text;
  const isResume = args.includes("--resume");
  const sessionId = isResume ? args[args.indexOf("--resume")+1] : "sess-e2e-1";
  console.log(JSON.stringify({ type: "system", subtype:"init", session_id: sessionId }));
  console.log(JSON.stringify({
    type:"assistant", message:{content:[{type:"text",text:(isResume ? "RESUMED:" : "NEW:") + input.trim()}]}
  }));
  console.log(JSON.stringify({
    type:"result",subtype:"success",
    usage: { input_tokens: 5, output_tokens: 3 }
  }));
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

test("MCP Stdio server exposes 7 paired tools and runs 1:1 send/review/session/status/inspect end-to-end", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-mcp-e2e-"));
  const mockBin = createMockClaude(tmpDir);
  const runsDir = path.join(tmpDir, "runs");
  const bindingsFile = path.join(tmpDir, "bindings.json");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const serverEntry = path.resolve(process.cwd(), "dist", "index.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, "mcp"],
    env: {
      ...process.env,
       COMMANDCLAUDE_CLAUDE_BIN: mockBin,
      COMMANDCLAUDE_RUNS_DIR: runsDir,
      COMMANDCLAUDE_BINDINGS_FILE: bindingsFile,

      COMMANDCLAUDE_EXECUTOR_CHARTER: "off",
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "commandclaude-test-client", version: "0.3.0" });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    return { res, body };
  };

  try {
    await client.connect(transport);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "worker_cancel",
      "worker_inspect",
      "worker_review",
      "worker_send",
      "worker_session",
      "worker_status",
      "worker_wait",
    ]);

    const { body: turn1 } = await call("worker_send", {
      conversation_id: "conv-e2e",
      message: "hello from mcp",
      cwd: repoDir,
      wait_seconds: 10,
    });
    assert.equal(turn1.status, "completed");
    assert.equal(turn1.session_id, "sess-e2e-1");
    assert.equal(turn1.turn_number, 1);
    assert.equal(turn1.resumed_session, false);
    assert.equal(turn1.last_message, "NEW:hello from mcp");

    // Second worker_send on same conversation_id auto-resumes!
    const { body: turn2 } = await call("worker_send", {
      conversation_id: "conv-e2e",
      message: "tighten edge cases",
      cwd: repoDir,
    });
    assert.equal(turn2.status, "completed");
    assert.equal(turn2.turn_number, 2);
    assert.equal(turn2.resumed_session, true);
    assert.equal(turn2.session_id, "sess-e2e-1");
    assert.equal(turn2.last_message, "RESUMED:tighten edge cases");

    // worker_review reuses the paired session by default.
    const { body: pairedReview } = await call("worker_review", {
      conversation_id: "conv-e2e",
      cwd: repoDir,
    });
    assert.equal(pairedReview.status, "completed");
    assert.equal(pairedReview.resumed_session, true);
    assert.equal(pairedReview.session_id, "sess-e2e-1");

    // worker_session get & worker_status reflect binding + 3 jobs.
    const { body: sessInfo } = await call("worker_session", {
      action: "get",
      conversation_id: "conv-e2e",
    });
    assert.equal(sessInfo.bound, true);
    assert.equal(sessInfo.binding.session_id, "sess-e2e-1");

    const { body: statusJson } = await call("worker_status", {
      conversation_id: "conv-e2e",
      limit: 5,
    });
    assert.equal(statusJson.binding.session_id, "sess-e2e-1");
    assert.equal(statusJson.jobs.length, 3);

    const { body: inspectJson } = await call("worker_inspect", {
      job_id: turn1.job_id,
      section: "last_message",
    });
    assert.equal(inspectJson.content, "NEW:hello from mcp");

    const { body: history } = await call("worker_session", {
      action: "history", conversation_id: "conv-e2e", limit: 2, offset: 1, worker: "claude",
    });
    assert.equal(history.total, 3);
    assert.deepEqual(history.jobs.map((job: { job_id: string }) => job.job_id), [turn2.job_id, turn1.job_id]);
    const { body: empty } = await call("worker_status", { conversation_id: "missing-pair" });
    assert.deepEqual(empty.jobs, []);
    const { body: writable } = await call("worker_send", {
      conversation_id: "conv-e2e", cwd: repoDir, message: "switch back to editing",
      permission_mode: "workspace-write", wait_seconds: 10,
    });
    assert.equal(writable.resumed_session, true);
    assert.equal(writable.session_id, turn1.session_id);
    assert.equal(writable.permission_mode, "workspace-write");
    const { body: timedReview, res: reviewResponse } = await call("worker_review", {
      conversation_id: "conv-e2e", cwd: repoDir, timeout_seconds: 10, wait_seconds: 10,
    });
    assert.notEqual(reviewResponse.isError, true);
    assert.equal(timedReview.status, "completed");

  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


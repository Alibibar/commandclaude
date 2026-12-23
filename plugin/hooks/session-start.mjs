#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const expand = (value) => value === "~" ? os.homedir()
  : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;

const quote = (value) => /^[a-zA-Z0-9_@%+=:,./-]+$/.test(value)
  ? value
  : `'${value.replaceAll("'", "'\\''")}'`;

function defaultWaitDir() {
  return path.join(
    process.platform === "win32" ? os.tmpdir() : "/tmp",
    `commandclaude-${process.getuid?.() ?? "user"}`,
  );
}

function loadPluginMcpEnv() {
  try {
    const cfgPath = fileURLToPath(new URL("../mcp_config.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const env = parsed?.mcpServers?.commandclaude?.env;
    return env && typeof env === "object" && !Array.isArray(env) ? env : {};
  } catch {
    return {};
  }
}

function readEnv(name, fallbackEnv) {
  const direct = process.env[name]?.trim();
  if (direct) return direct;
  const fromCfg = typeof fallbackEnv[name] === "string" ? fallbackEnv[name].trim() : "";
  return fromCfg || undefined;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return undefined; }
}

function hasLiveHeartbeat(waitDir, record) {
  const file = record?.heartbeat_file;
  if (record?.status !== "running" || typeof file !== "string" || !/^supervisor-\d+\.hb$/.test(file)) return false;
  const ttl = record.heartbeat_ttl_ms;
  try {
    const stat = fs.statSync(path.join(waitDir, file));
    return stat.isFile() && Date.now() - stat.mtimeMs <= (Number.isFinite(ttl) && ttl > 0 ? ttl : 60000);
  } catch { return false; }
}

function conversationJob(runs, jobId, conversationId) {
  if (typeof jobId !== "string" || !jobId || path.basename(jobId) !== jobId || jobId === "." || jobId === "..") return;
  const meta = readJson(path.join(runs, jobId, "meta.json"));
  if (meta?.conversation_id === conversationId && (meta.job_id === undefined || meta.job_id === jobId)) {
    return { ...meta, job_id: jobId };
  }
}

function newestRunningJob(runs, conversationId) {
  let entries;
  try { entries = fs.readdirSync(runs, { withFileTypes: true }); }
  catch { return undefined; }
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => conversationJob(runs, entry.name, conversationId))
    .filter((meta) => meta?.status === "running")
    .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") ||
      (b.timeline_sequence ?? 0) - (a.timeline_sequence ?? 0) || b.job_id.localeCompare(a.job_id))[0];
}

function restoreNotice() {
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const conversationId = typeof input?.conversationId === "string" ? input.conversationId.trim() : "";
    if (!conversationId) return {};
    const mcpEnv = loadPluginMcpEnv();
    const stateDir = expand(readEnv("COMMANDCLAUDE_HOME", mcpEnv) || "~/.commandclaude");
    const file = expand(readEnv("COMMANDCLAUDE_BINDINGS_FILE", mcpEnv) || path.join(stateDir, "bindings.json"));
    const bindings = readJson(file);
    const saved = bindings && Object.hasOwn(bindings, conversationId) ? bindings[conversationId] : undefined;
    const binding = typeof saved?.session_id === "string" && saved.session_id && typeof saved.cwd === "string" ? saved : undefined;
    const runs = expand(readEnv("COMMANDCLAUDE_RUNS_DIR", mcpEnv) || path.join(stateDir, "runs"));
    const boundJobId = binding?.latest_job_id || binding?.last_job_id;
    let meta = conversationJob(runs, boundJobId, conversationId);
    if (meta?.status !== "running") meta = newestRunningJob(runs, conversationId) ?? meta;
    if (!binding && !meta) return {};
    const jobId = meta?.job_id ?? boundJobId;
    const lastJob = meta ? ` (${meta.kind}, ${meta.status})` : "";
    const extraLines = [];
    if (meta?.status === "running") {
      const waitDir = expand(readEnv("COMMANDCLAUDE_WAIT_DIR", mcpEnv) || defaultWaitDir());
      const waitScript = path.join(waitDir, "wait.mjs");
      const waitRecord = readJson(path.join(waitDir, "jobs", `${jobId}.json`));
      const lastReply = path.join(runs, jobId, "last-message.md");
      const act = typeof meta.current_activity === "string" && meta.current_activity.trim()
        ? ` (${meta.current_activity.replace(/\s+/g, " ").trim().slice(0, 120)})` : "";
      extraLines.push(`Active job phase: ${meta.phase || "running"}${act}`);
      if (["completed", "failed", "timed_out", "cancelled"].includes(waitRecord?.status) && fs.existsSync(lastReply)) {
        extraLines.push(`Last reply file: ${lastReply}`);
      } else if (fs.existsSync(waitScript) && hasLiveHeartbeat(waitDir, waitRecord)) {
        extraLines.push(`Resume waiting with await_command: ${quote(process.execPath)} ${quote(waitScript)} ${quote(jobId)}`);
      } else {
        extraLines.push(`Resume waiting with: worker_wait(job_id=${JSON.stringify(jobId)})`);
      }
    } else if (meta) {
      const lastReply = path.join(runs, jobId, "last-message.md");
      if (fs.existsSync(lastReply)) extraLines.push(`Last reply file: ${lastReply}`);
    }
    const message = [
      binding ? "Restored commandclaude 1:1 pairing." : "Found a running commandclaude job.",
      `Conversation: ${conversationId}`,
      `Worker: ${binding?.worker || meta?.worker || "claude"}; session: ${binding?.session_id || meta?.session_id || "pending"}`,
      `Workspace: ${meta?.cwd ?? binding?.cwd}`,
      `Send turns: ${binding?.turn_count ?? 0}; last job: ${jobId || "none"}${lastJob}`,
      ...extraLines,
      "Continue through worker_send using this conversation ID. Check worker_status before starting another turn.",
    ].join("\n");
    return { injectSteps: [{ systemMessage: { systemMessage: message, metadata: { user_markdown: message } } }] };
  } catch { return {}; }
}

process.stdout.write(`${JSON.stringify(restoreNotice())}\n`);

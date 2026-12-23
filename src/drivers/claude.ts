import { claudeEvents } from "./claude-events.js";
import fs from "node:fs";
import path from "node:path";
import { buildAugmentedEnv } from "../config.js";
import type { DriverCallbacks, WorkerDriver, WorkerRunRequest } from "../types.js";
import { StreamProcess } from "./stream-process.js";
import { shellQuote } from "./shell-quote.js";

const mimeTypes = new Map(Object.entries({
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp",
}));

export function claudeInput(req: WorkerRunRequest): string {
  let bytes = 0;
  const images = (req.images ?? []).map(file => {
    const media_type = mimeTypes.get(path.extname(file).toLowerCase());
    const stat = fs.statSync(file);
    bytes += stat.size;
    if (!media_type || !stat.isFile() || bytes > 20 * 1024 * 1024) {
      throw new Error("Expected PNG, JPEG, GIF or WebP files totaling at most 20 MiB");
    }
    return { type: "image", source: { type: "base64", media_type, data: fs.readFileSync(file, "base64") } };
  });
  return JSON.stringify({ type: "user", message: { role: "user",
    content: [...images, { type: "text", text: req.prompt }] } }) + "\n";
}

export function buildClaudeArgs(req: WorkerRunRequest): string[] {
  const args = ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"];
  if (req.resume) {
    if (!req.sessionId || req.sessionId.startsWith("-")) throw new Error("Claude resume requires a session ID");
    args.push("--resume", req.sessionId);
  }
  if (req.model) args.push("--model", req.model);
  if (req.reasoningEffort) args.push("--effort", req.reasoningEffort);
  // Only allow value options that cannot replace the transport or change permissions.
  for (let i = 0; i < req.extraArgs.length; i++) {
    const key = req.extraArgs[i];
    if (key.includes("\0")) throw new Error("Invalid null bytes");
    const value = req.extraArgs[++i];
    if (!["--max-budget-usd", "--fallback-model", "--max-turns"].includes(key) || !value || value.startsWith("-")) {
      throw new Error("Unsupported Claude extra_args option: " + key);
    }
    args.push(key, value);
  }
  switch (req.permissionMode) {
    case "read-only":
      args.push("--permission-mode", "dontAsk", "--strict-mcp-config", "--disable-slash-commands",
        "--safe-mode", "--system-prompt-snapshot", "off",
        "--disallowedTools", "Bash,PowerShell,Edit,Write,NotebookEdit,Agent,Task,WebFetch,WebSearch,Workflow",
        "--tools", "Read,Glob,Grep", "--allowedTools", "Read,Glob,Grep");
      break;
    case "workspace-write": args.push("--permission-mode", "acceptEdits"); break;
    case "bypass": args.push("--dangerously-skip-permissions"); break;
  }
  if (args.some(arg => arg.includes("\0")) || req.cwd.includes("\0")) throw new Error("Invalid null byte");
  return args;
}

export class ClaudeExecDriver extends StreamProcess implements WorkerDriver {
  readonly name = "claude";
  constructor(bin = "claude", maxLineBytes?: number) { super(bin, maxLineBytes); }
  validateRequest(req: WorkerRunRequest) { buildClaudeArgs(req); }
  start(req: WorkerRunRequest, callbacks: DriverCallbacks) {
    const env = buildAugmentedEnv(req.env ?? process.env);
    const parse = claudeEvents(line => callbacks.onStdoutLine(line));
    return this.launch(req, {...callbacks, onStdoutLine(line, truncated) {
      if (!truncated) parse(line);
    }}, env, buildClaudeArgs(req), claudeInput(req));
  }
  takeoverCommand(id: string, cwd?: string) {
    return (cwd ? "cd " + shellQuote(cwd) + " && " : "") + shellQuote(this.bin) + " --resume " + shellQuote(id);
  }
}

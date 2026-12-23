import type { ParsedEvent, TokenUsage } from "../types.js";
import { StringDecoder } from "node:string_decoder";
import { LINE_TRUNCATED_SUFFIX } from "./process-group.js";

export interface JsonlSnapshot {
  reconnectCount: number;
  lastReconnectError?: string;
  sessionId?: string;
  usage?: TokenUsage;
  lastAgentMessage?: string;
  commandsRun: string[];
  filesTouched: string[];
  recentActivity: string[];
  rawTailLines: string[];
  errors: string[];
  warnings: string[];
  reasoningBlocks: string[];
  reasoningTruncated: boolean;
  oversizedAgentMessageTruncated: boolean;
  turnFailed: boolean;
  turnCompleted: boolean;
}

const MAX_COMMANDS = 30;
const MAX_ACTIVITY = 25;
const MAX_RAW_TAIL = 40;
const MAX_ERRORS = 20;
const MAX_REASONING_BLOCKS = 500;
const MAX_REASONING_BYTES = 2 * 1024 * 1024;
const MODEL_MISMATCH_WARNING = "model_mismatch_on_resume";

function isModelMismatchAdvisory(text: string): boolean {
  return /^This session was recorded with model .+ but is resuming with /i.test(text);
}

export function isReconnectMessage(text: string): boolean {
  return /reconnecting|waiting for network|connection failed|error sending request/i.test(text);
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return undefined;
}

function safeToString(val: unknown): string {
  if (typeof val === "string") return val;
  if (
    typeof val === "number" ||
    typeof val === "boolean" ||
    typeof val === "bigint"
  ) {
    return `${val}`;
  }
  try {
    return JSON.stringify(val) ?? "";
  } catch {
    return "[unprintable]";
  }
}

function asString(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function asNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function extractTextFromContent(val: unknown): string | undefined {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    const chunks: string[] = [];
    for (const part of val) {
      const rec = asRecord(part);
      const t = asString(rec?.text) ?? asString(rec?.content);
      if (t) chunks.push(t);
    }
    return chunks.length > 0 ? chunks.join("\n") : undefined;
  }
  return undefined;
}

function pushBounded(list: string[], item: string, limit: number): void {
  if (!item) return;
  list.push(item);
  if (list.length > limit) {
    list.splice(0, list.length - limit);
  }
}

function pushUniqueBounded(list: string[], item: string, limit: number): void {
  if (!item) return;
  if (!list.includes(item)) {
    pushBounded(list, item, limit);
  }
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const input = asNumber(rec.input_tokens);
  const cached = asNumber(rec.cached_input_tokens);
  const output = asNumber(rec.output_tokens);
  if (input === undefined && cached === undefined && output === undefined) {
    return undefined;
  }
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
  };
}

/**
 * Tolerant, duck-typed JSONL stream parser.
 * Never throws on malformed lines or future CLI schema changes.
 */
export class JsonlStreamParser {
  private buffer = "";
  private sessionId?: string;
  private usage?: TokenUsage;
  private lastAgentMessage?: string;
  private fallbackAgentMessage?: string;
  private readonly commandsRun: string[] = [];
  private readonly filesTouched = new Set<string>();
  private readonly recentActivity: string[] = [];
  private readonly rawTailLines: string[] = [];
  private readonly errors: string[] = [];
  private readonly warnings = new Set<string>();
  private readonly reasoning: { id?: string; text: string; bytes: number }[] = [];
  private reasoningTruncated = false;
  private oversizedAgentMessageTruncated = false;

  private turnFailed = false;
  private turnCompleted = false;
  private reconnectCount = 0;
  private lastReconnectError?: string;

  private captureReasoning(text: string, id?: string): void {
    let bytes = Buffer.byteLength(text);
    let bounded = text;
    if (bytes > MAX_REASONING_BYTES) {
      bounded = new StringDecoder("utf8").write(Buffer.from(text, "utf8").subarray(0, MAX_REASONING_BYTES));
      bytes = Buffer.byteLength(bounded);
      this.reasoningTruncated = true;
    }
    let index = id ? this.reasoning.findIndex((entry) => entry.id === id) : -1;
    if (index < 0) index = this.reasoning.findIndex((entry) => entry.text === bounded);
    if (index < 0 && !id && this.reasoning.at(-1) && bounded.startsWith(this.reasoning.at(-1)!.text)) {
      index = this.reasoning.length - 1;
    }
    if (index >= 0) this.reasoning.splice(index, 1);
    this.reasoning.push({ id, text: bounded, bytes });
    let total = this.reasoning.reduce((sum, entry) => sum + entry.bytes, 0);
    while (this.reasoning.length > MAX_REASONING_BLOCKS || total > MAX_REASONING_BYTES) {
      total -= this.reasoning.shift()!.bytes;
      this.reasoningTruncated = true;
    }
  }

  push(chunk: string): ParsedEvent[] {
    this.buffer += chunk;
    const events: ParsedEvent[] = [];
    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim().length > 0) {
        events.push(this.parseLine(line));
      }
      idx = this.buffer.indexOf("\n");
    }
    return events;
  }

  flush(): ParsedEvent[] {
    const remaining = this.buffer.replace(/\r$/, "").trim();
    this.buffer = "";
    if (!remaining) return [];
    return [this.parseLine(remaining)];
  }

  parseTruncatedLine(prefix: string): ParsedEvent {
    const timestamp = new Date().toISOString();
    this.warnings.add("oversized_jsonl_line_truncated");
    let depth = 0;
    let inItem = false;
    let key: string | undefined;
    let eventType: string | undefined;
    let itemType: string | undefined;
    let id: string | undefined;
    for (const [token] of prefix.matchAll(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|[{}\[\],]/g)) {
      if (token === "{" || token === "[") {
        if (depth === 1 && key === '"item"' && token === "{") {
          inItem = true;
          key = undefined;
        }
        depth++;
      } else if (token === "}" || token === "]") {
        if (depth === 2) inItem = false;
        depth--;
      } else if (token === ",") {
        key = undefined;
      } else if (depth === 1 || (depth === 2 && inItem)) {
        if (!key) key = token;
        else if (key === '"type"') {
          if (inItem) itemType = token;
          else eventType = token;
        } else if (inItem && key === '"id"') id = token;
      }
      if (eventType && itemType && id) break;
    }
    if (itemType === '"agent_message"' || itemType === '"assistant_message"') {
      this.oversizedAgentMessageTruncated = true;
    } else if (eventType === '"item.completed"' && (itemType === '"command_execution"' || itemType === '"command"')) {
      let itemId: string | undefined;
      try { if (id) itemId = asString(JSON.parse(id)); } catch {}
      return { kind: "command", timestamp, itemId, status: "completed", command: "(oversized output truncated)" };
    }
    return { kind: "warning", timestamp, text: "Oversized JSONL line truncated" };
  }

  parseLine(line: string): ParsedEvent {
    if (line.endsWith(LINE_TRUNCATED_SUFFIX)) return this.parseTruncatedLine(line.slice(0, -LINE_TRUNCATED_SUFFIX.length));
    const timestamp = new Date().toISOString();

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      pushBounded(this.rawTailLines, line, MAX_RAW_TAIL);
      pushBounded(this.recentActivity, line.slice(0, 200), MAX_ACTIVITY);
      return { kind: "raw", timestamp, text: line };
    }

    const obj = asRecord(parsed);
    if ((asRecord(obj?.item) ?? obj)?.type !== "reasoning") pushBounded(this.rawTailLines, line, MAX_RAW_TAIL);
    if (!obj) {
      return { kind: "raw", timestamp, text: line };
    }

    if (typeof obj.kind === "string" && typeof obj.timestamp === "string") {
      const ev = obj as unknown as ParsedEvent;
      if (ev.sessionId) this.sessionId = ev.sessionId;
      if (ev.usage) this.usage = ev.usage;
      if (ev.kind === "turn_completed") this.turnCompleted = true;
      if (ev.kind === "turn_failed") {
        this.turnFailed = true;
        pushBounded(this.errors, ev.text ?? "Claude failed", MAX_ERRORS);
      }
      if (ev.kind === "agent_message" && ev.text) this.lastAgentMessage = ev.text;
      if (ev.kind === "command" && ev.command && ev.status !== "in_progress") {
        const suffix = ev.exitCode === undefined ? "" : " (exit " + ev.exitCode + ")";
        pushUniqueBounded(this.commandsRun, ev.command.replace(/\s+/g, " ").slice(0,180) + suffix, MAX_COMMANDS);
      }
      if (ev.kind === "file_change" && ev.status === "completed") {
        for (const file of ev.files ?? []) this.filesTouched.add(file);
      }
      pushBounded(this.recentActivity, (ev.command ?? ev.tool ?? ev.text ?? ev.kind).slice(0,200), MAX_ACTIVITY);
      return ev;
    }
    // Previously persisted job logs used thread/item records.
    const sessionId =
      asString(obj.thread_id) ??
      asString(obj.session_id) ??
      asString(asRecord(obj.thread)?.id) ??
      asString(asRecord(obj.session)?.id);
    if (sessionId) {
      this.sessionId = sessionId;
    }

    const usage =
      parseUsage(obj.usage) ?? parseUsage(asRecord(obj.turn)?.usage);
    if (usage) {
      this.usage = usage;
    }

    const type = asString(obj.type) ?? "";

    if (type === "thread.started" || type === "session.started") {
      pushBounded(
        this.recentActivity,
        `session started${sessionId ? `: ${sessionId}` : ""}`,
        MAX_ACTIVITY,
      );
      return { kind: "thread_started", timestamp, sessionId, raw: obj };
    }

    if (type === "turn.started") {
      pushBounded(this.recentActivity, "turn started", MAX_ACTIVITY);
      return { kind: "turn_started", timestamp, raw: obj };
    }

    if (type === "turn.completed") {
      this.turnCompleted = true;
      pushBounded(this.recentActivity, "turn completed", MAX_ACTIVITY);
      return { kind: "turn_completed", timestamp, usage, raw: obj };
    }

    if (type === "turn.failed" || type === "error") {
      if (type === "turn.failed") this.turnFailed = true;
      const errMsg =
        asString(asRecord(obj.error)?.message) ??
        asString(obj.message) ??
        asString(obj.error) ??
        "Unknown worker error";
      if (type === "error" && isReconnectMessage(errMsg)) {
        this.reconnectCount++;
        this.lastReconnectError = errMsg;
      } else {
        pushBounded(this.errors, errMsg, MAX_ERRORS);
      }
      pushBounded(this.recentActivity, `error: ${errMsg}`, MAX_ACTIVITY);
      return { kind: type === "turn.failed" ? "turn_failed" : "error", timestamp, text: errMsg, raw: obj };
    }

    if (type === "warning") {
      const warnMsg = asString(obj.message) ?? asString(obj.text) ?? "worker warning";
      pushBounded(this.recentActivity, `warning: ${warnMsg}`, MAX_ACTIVITY);
      return { kind: "warning", timestamp, text: warnMsg, raw: obj };
    }

    if (type.startsWith("item.") || asRecord(obj.item) || type === "reasoning") {
      return this.parseItemEvent(type, obj, timestamp);
    }

    // Fallback: extract any plausible assistant message field from unfamiliar schemas.
    const fallbackText =
      asString(obj.text) ??
      asString(obj.message) ??
      extractTextFromContent(obj.content);
    if (fallbackText) {
      this.fallbackAgentMessage = fallbackText;
      pushBounded(this.recentActivity, fallbackText.slice(0, 160), MAX_ACTIVITY);
    }

    return {
      kind: "unknown",
      timestamp,
      sessionId,
      usage,
      text: fallbackText,
      raw: obj,
    };
  }

  private parseItemEvent(
    eventType: string,
    obj: Record<string, unknown>,
    timestamp: string,
  ): ParsedEvent {
    const item = asRecord(obj.item) ?? obj;
    const itemType = asString(item.type) ?? "";
    const status = asString(item.status) ?? eventType;

    if (
      itemType === "agent_message" ||
      itemType === "assistant_message" ||
      itemType === "message"
    ) {
      const text =
        asString(item.text) ??
        extractTextFromContent(item.content) ??
        asString(item.message);
      if (text) {
        this.lastAgentMessage = text;
        pushBounded(this.recentActivity, `message: ${text.slice(0, 140)}`, MAX_ACTIVITY);
      }
      return { kind: "agent_message", timestamp, text, status, raw: obj };
    }

    if (itemType === "mcp_tool_call") {
      const server = asString(item.server);
      const toolName = asString(item.tool) ?? asString(item.name);
      const tool = server && toolName ? `${server}/${toolName}` : toolName ?? server ?? "mcp_tool";
      const errText = asString(asRecord(item.error)?.message) ?? asString(item.error);
      const failed = Boolean(errText) || status === "failed" || status === "error";
      const completed = eventType === "item.completed" || failed || status === "completed";
      const activity = failed ? `mcp failed: ${tool}: ${errText ?? "failed"}`
        : completed ? `mcp: ${tool} (ok)` : `mcp: ${tool}`;
      pushBounded(this.recentActivity, activity, MAX_ACTIVITY);
      return { kind: "mcp_tool_call", timestamp, itemId: asString(item.id), tool, text: errText,
        status: failed ? "failed" : completed ? "completed" : status, raw: obj };
    }

    if (itemType === "reasoning") {
      const text =
        asString(item.text) ?? extractTextFromContent(item.content);
      if (text) {
        this.captureReasoning(text, asString(item.id));
        pushBounded(this.recentActivity, "thinking", MAX_ACTIVITY);
      }
      return { kind: "reasoning", timestamp, text, status, raw: obj };
    }

    if (
      itemType === "command_execution" ||
      itemType === "command" ||
      itemType === "shell" ||
      asString(item.command)
    ) {
      const itemId = asString(item.id);
      const rawCmdArray = Array.isArray(item.cmd) ? item.cmd.map(safeToString) : undefined;
      const rawCommand = asString(item.command) ?? (rawCmdArray ? rawCmdArray.join(" ") : undefined);
      const command = rawCommand ?? asString(item.aggregated_output);
      const exitCode = asNumber(item.exit_code);
      const isCompleted =
        eventType === "item.completed" ||
        exitCode !== undefined ||
        (!eventType.startsWith("item.started") && !eventType.startsWith("item.updated"));
      if (command) {
        const compactCmd = command.replace(/\s+/g, " ").trim();
        const clippedCmd =
          compactCmd.length > 180 ? `${compactCmd.slice(0, 177)}...` : compactCmd;
        const label =
          exitCode !== undefined ? `${clippedCmd} (exit ${exitCode})` : clippedCmd;
        if (isCompleted) {
          pushUniqueBounded(this.commandsRun, label, MAX_COMMANDS);
        }
        if (isCompleted || eventType === "item.started") {
          pushBounded(this.recentActivity, `cmd: ${label.slice(0, 140)}`, MAX_ACTIVITY);
        }
      }
      return {
        kind: "command",
        timestamp,
        itemId,
        command,
        exitCode,
        status,
        raw: obj,
      };
    }

    if (
      itemType === "file_change" ||
      itemType === "patch" ||
      itemType === "edit" ||
      Array.isArray(item.changes)
    ) {
      const files: string[] = [];
      if (Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          const rec = asRecord(ch);
          const fp = asString(rec?.path) ?? asString(rec?.file);
          if (fp) files.push(fp);
        }
      }
      const singlePath = asString(item.path) ?? asString(item.file);
      if (singlePath) files.push(singlePath);

      if (eventType !== "item.started" && !/^(in_progress|failed|cancelled)$/i.test(status)) {
        for (const f of files) this.filesTouched.add(f);
      }
      if (files.length > 0) {
        pushBounded(
          this.recentActivity,
          `files: ${files.join(", ").slice(0, 140)}`,
          MAX_ACTIVITY,
        );
      }
      return { kind: "file_change", timestamp, itemId: asString(item.id), files, status, raw: obj };
    }

    if (itemType === "error") {
      const errMsg = asString(item.message) ?? asString(item.text) ?? "item error";
      if (isModelMismatchAdvisory(errMsg)) {
        this.warnings.add(MODEL_MISMATCH_WARNING);
        pushBounded(this.recentActivity, `warning: ${errMsg}`, MAX_ACTIVITY);
        return { kind: "warning", timestamp, text: errMsg, status, raw: obj };
      }
      if (isReconnectMessage(errMsg)) {
        this.reconnectCount++;
        this.lastReconnectError = errMsg;
      } else {
        pushBounded(this.errors, errMsg, MAX_ERRORS);
      }
      pushBounded(this.recentActivity, `error: ${errMsg}`, MAX_ACTIVITY);
      return { kind: "error", timestamp, text: errMsg, status, raw: obj };
    }

    const fallbackText =
      asString(item.text) ?? extractTextFromContent(item.content);
    return {
      kind: "unknown",
      timestamp,
      text: fallbackText,
      status,
      raw: obj,
    };
  }

  getSnapshot(): JsonlSnapshot {
    return {
      reconnectCount: this.reconnectCount,
      lastReconnectError: this.lastReconnectError,
      sessionId: this.sessionId,
      usage: this.usage,
      lastAgentMessage: this.lastAgentMessage ?? this.fallbackAgentMessage,
      commandsRun: [...this.commandsRun],
      filesTouched: [...this.filesTouched],
      recentActivity: [...this.recentActivity],
      rawTailLines: [...this.rawTailLines],
      errors: [...this.errors],
      warnings: [...this.warnings],
      reasoningBlocks: this.reasoning.map((entry) => entry.text),
      reasoningTruncated: this.reasoningTruncated,
      oversizedAgentMessageTruncated: this.oversizedAgentMessageTruncated,
      turnFailed: this.turnFailed,
      turnCompleted: this.turnCompleted,
    };
  }
}

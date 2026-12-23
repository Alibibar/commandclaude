import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig, PermissionMode } from "./types.js";

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "inherit",
  "read-only",
  "workspace-write",
  "bypass",
]);

export function defaultWaitDir(): string {
  return path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "commandclaude-" + (process.getuid?.() ?? "user"));
}

export const DEFAULT_MAX_BRIEF_CHARS = 6000;

export const DEFAULT_EXECUTOR_CHARTER =
  "You are the Claude Code implementation partner for Antigravity. Follow the agreed scope and project instructions. " +
  "Use Read, Glob and Grep to inspect relevant files and Edit or Write for changes. Protect existing user work. " +
  "Respect allowed_paths and configured permissions. Run requested verification when permitted. " +
  "Report changed files, observed test results, failures and remaining blockers concisely. Do not claim unverified success.";

export function parseExecutorCharter(raw: string | undefined): string | undefined {
  if (raw === undefined) return DEFAULT_EXECUTOR_CHARTER;
  const trimmed = raw.trim();
  if (!trimmed || /^(off|false|none|0)$/i.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Expand a leading `~/` against the current home directory.
 */
export function expandHome(p: string, homeDir = os.homedir()): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
  return p;
}


/**
 * Split a shell-like argument string respecting single and double quotes.
 */
export function parseExtraArgs(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item));
      }
    } catch {
      // Fall through to shell-style splitting if JSON parse fails.
    }
  }

  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;
  let hasToken = false;

  for (const ch of trimmed) {
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

function parseIntBounded(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseTimeoutSeconds(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return fallback;
  return value === 0 ? 0 : Math.min(86400, Math.max(10, value));
}

function parsePermissionMode(raw: string | undefined): PermissionMode {
  if (raw && VALID_PERMISSION_MODES.has(raw as PermissionMode)) {
    return raw as PermissionMode;
  }
  return "inherit";
}

/**
 * Augment PATH with common user-local binary directories missing in non-login shells.
 */
export function buildAugmentedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): NodeJS.ProcessEnv {
  const existingPath = baseEnv.PATH ?? "";
  const parts = existingPath.split(path.delimiter).filter(Boolean);
  const additions = [
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".npm-global", "bin"),
    "/usr/local/bin",
  ];
  for (const dir of additions) {
    if (!parts.includes(dir)) {
      parts.unshift(dir);
    }
  }
  return {
    ...baseEnv,
    PATH: parts.join(path.delimiter),
  };
}

/**
 * Resolve an executable path either directly or across PATH.
 */
export function resolveBinary(
  binName: string,
  envPath = buildAugmentedEnv().PATH ?? "",
): string | undefined {
  const expanded = expandHome(binName);
  if (expanded.includes(path.sep)) {
    try {
      fs.accessSync(expanded, fs.constants.X_OK);
      return expanded;
    } catch {
      return undefined;
    }
  }

  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, expanded);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isDirectory()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Keep scanning PATH.
    }
  }
  return undefined;
}

/**
 * Load runtime configuration from environment variables with safe defaults.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const homeDir = os.homedir();
  const stateDir = path.resolve(expandHome(env.COMMANDCLAUDE_HOME?.trim() || "~/.commandclaude", homeDir));
  const claudeBin = expandHome(env.COMMANDCLAUDE_CLAUDE_BIN?.trim() || "claude", homeDir);
  const maxWaitSeconds = parseIntBounded(
    env.COMMANDCLAUDE_MAX_WAIT_SECONDS,
    55,
    5,
    300,
  );
  const defaultWaitSeconds = parseIntBounded(
    env.COMMANDCLAUDE_DEFAULT_WAIT_SECONDS,
    45,
    0,
    maxWaitSeconds,
  );

  return {
    waitDir: path.resolve(expandHome(env.COMMANDCLAUDE_WAIT_DIR?.trim() || defaultWaitDir(), homeDir)),
    detachJobs: !/^(false|0|off)$/i.test(env.COMMANDCLAUDE_DETACH_JOBS?.trim() ?? ""),
    claudeBin: claudeBin.includes(path.sep) ? path.resolve(claudeBin) : claudeBin,
    runsDir: path.resolve(expandHome(
      env.COMMANDCLAUDE_RUNS_DIR?.trim() || path.join(stateDir, "runs"),
      homeDir,
    )),
    bindingsFile: path.resolve(expandHome(
      env.COMMANDCLAUDE_BINDINGS_FILE?.trim() || path.join(stateDir, "bindings.json"),
      homeDir,
    )),
    maxLogBytes: parseIntBounded(
      env.COMMANDCLAUDE_MAX_LOG_BYTES,
      50 * 1024 * 1024,
      4096,
      500 * 1024 * 1024,
    ),
    defaultPermissionMode: parsePermissionMode(
      env.COMMANDCLAUDE_PERMISSION_MODE?.trim(),
    ),
    extraArgs: parseExtraArgs(env.COMMANDCLAUDE_EXTRA_ARGS),
    defaultWaitSeconds,
    maxWaitSeconds,
    defaultTimeoutSeconds: parseTimeoutSeconds(
      env.COMMANDCLAUDE_DEFAULT_TIMEOUT_SECONDS,
      3600,
    ),
    defaultIdleTimeoutSeconds: parseTimeoutSeconds(
      env.COMMANDCLAUDE_DEFAULT_IDLE_TIMEOUT_SECONDS,
      0,
    ),
    defaultModel: env.COMMANDCLAUDE_DEFAULT_MODEL?.trim() || undefined,
    maxBriefChars: parseIntBounded(
      env.COMMANDCLAUDE_MAX_BRIEF_CHARS,
      DEFAULT_MAX_BRIEF_CHARS,
      500,
      50000,
    ),
    executorCharter: parseExecutorCharter(env.COMMANDCLAUDE_EXECUTOR_CHARTER),
  };
}


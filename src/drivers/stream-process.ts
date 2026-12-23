import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { buildAugmentedEnv, resolveBinary } from "../config.js";
import { createBoundedLineReader, forceKillProcessGroup, killProcessGroup } from "./process-group.js";
import type { DriverCallbacks, DriverHealth, WorkerHandle, WorkerRunRequest } from "../types.js";

const execFileAsync = promisify(execFile);

export abstract class StreamProcess {
  abstract readonly name: string;
  constructor(protected readonly bin: string, private readonly maxLineBytes = 32 * 1024 * 1024) {}

  protected launch(req: WorkerRunRequest, callbacks: DriverCallbacks, env: NodeJS.ProcessEnv,
    args: string[], input: string): WorkerHandle {
    const resolved = resolveBinary(this.bin, env.PATH) ?? this.bin;
    const stdout = createBoundedLineReader((line, truncated) => {
      if (truncated) callbacks.onLineTruncated?.();
      if (line.trim().length > 0) callbacks.onStdoutLine(line, truncated);
    }, this.maxLineBytes);

    const child = spawn(resolved, args, {
      cwd: req.cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    callbacks.onSpawned?.(child.pid);

    let exited = false;
    let pipeDrainTimedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    const finish = (
      exitCode: number | null,
      signal: string | null,
      error?: string,
    ): void => {
      if (exited) return;
      exited = true;
      clearTimeout(drainTimer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      stdout.flush();
      callbacks.onExit({ exitCode, signal, error, ...(pipeDrainTimedOut && { pipeDrainTimedOut }) });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      callbacks.onActivity?.();
      stdout.push(chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      callbacks.onStderrChunk(chunk);
    });

    child.on("error", (err: Error) => {
      finish(null, null, `Failed to spawn ${this.name} (${resolved}): ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      if (exited) return;
      drainTimer = setTimeout(() => {
        pipeDrainTimedOut = true;
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, 250);
      drainTimer.unref();
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child exits before consuming stdin.
    });
    child.stdin.write(input);
    child.stdin.end();

    return {
      pid: child.pid,
      cancel: (graceMs?: number) => {
        if (killTimer) clearTimeout(killTimer);
        killTimer = killProcessGroup(child.pid, graceMs);
      },
      forceKill: () => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        forceKillProcessGroup(child.pid);
      },
    };
  }

  async checkHealth(baseEnv: NodeJS.ProcessEnv = process.env): Promise<DriverHealth> {
    const env = buildAugmentedEnv(baseEnv);
    const binPath = resolveBinary(this.bin, env.PATH);
    if (!binPath) {
      return {
        ok: false,
        worker: this.name,
        error: `${this.name} executable "${this.bin}" not found in PATH`,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync(binPath, ["--version"], {
        env,
        timeout: 5000,
      });
      const version = (stdout || stderr).trim();
      return {
        ok: true,
        worker: this.name,
        binPath,
        version: version || "unknown",
      };
    } catch (err) {
      return {
        ok: false,
        worker: this.name,
        binPath,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

}

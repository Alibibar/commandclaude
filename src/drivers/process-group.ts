import { StringDecoder } from "node:string_decoder";

export const LINE_TRUNCATED_SUFFIX = "...(line truncated)";

/** Send SIGKILL to the child process group, falling back to the single pid. */
export function forceKillProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already gone.
    }
  }
}

/** Terminate a process group, escalating to SIGKILL after the grace period. */
export function killProcessGroup(
  pid: number | undefined,
  graceMs = 3000,
): NodeJS.Timeout | undefined {
  if (!pid || pid <= 0) return undefined;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return undefined;
    }
  }

  const timer = setTimeout(() => forceKillProcessGroup(pid), Math.max(50, graceMs));
  timer.unref();
  return timer;
}

/**
 * Read UTF-8 lines using a fixed-size buffer. Emit an oversized line's prefix
 * once, then discard its remaining bytes through the next newline.
 */
export function createBoundedLineReader(
  onLine: (line: string, truncated: boolean) => void,
  maxLineBytes = 256 * 1024,
): { push: (chunk: string | Buffer) => void; flush: () => void } {
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0) {
    throw new RangeError("maxLineBytes must be a positive safe integer");
  }

  const buffer = Buffer.allocUnsafe(maxLineBytes);
  let length = 0;
  let discarding = false;

  const emit = (truncated: boolean): void => {
    const bytes = buffer.subarray(0, length);
    // A clipped prefix may end inside a UTF-8 character. Leave that character out.
    const text = truncated
      ? new StringDecoder("utf8").write(bytes)
      : bytes.toString("utf8");
    length = 0;
    onLine(text.replace(/\r$/, "") + (truncated ? LINE_TRUNCATED_SUFFIX : ""), truncated);
  };

  return {
    push(chunk) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      let start = 0;
      while (start < bytes.length) {
        const newline = bytes.indexOf(10, start);
        const end = newline === -1 ? bytes.length : newline;
        if (!discarding) {
          const remaining = maxLineBytes - length;
          const copied = Math.min(end - start, remaining);
          bytes.copy(buffer, length, start, start + copied);
          length += copied;
          if (end - start > remaining) {
            emit(true);
            discarding = true;
          }
        }
        if (newline === -1) break;
        if (!discarding) emit(false);
        discarding = false;
        start = end + 1;
      }
    },
    flush() {
      if (!discarding && length > 0) emit(false);
      length = 0;
      discarding = false;
    },
  };
}

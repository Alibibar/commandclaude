import { setTimeout as delay } from "node:timers/promises";
import type { ProgressNotification } from "@modelcontextprotocol/sdk/types.js";
import type { JobBrief } from "../types.js";

interface ProgressExtra {
  _meta?: { progressToken?: string | number };
  signal?: AbortSignal;
  sendNotification: (notification: ProgressNotification) => Promise<void>;
}

/** The host's request token is valid only until this reporter is closed. */
export function createProgressReporter(extra: ProgressExtra, now = Date.now) {
  const token = extra._meta?.progressToken;
  let closed = false;
  let lastSent = -Infinity;
  let sequence = 0;
  const pending = new Set<Promise<void>>();
  const onProgress = token === undefined ? undefined : (brief: JobBrief): void => {
    const timestamp = now();
    if (closed || extra.signal?.aborted || timestamp - lastSent < 1500) return;
    lastSent = timestamp;
    const message = `${brief.job_id}: ${brief.phase ?? brief.status}; ${brief.current_activity ?? ""}; idle ${Math.floor(brief.idle_seconds ?? 0)}s`.slice(0, 500);
    try {
      const sent = extra.sendNotification({ method: "notifications/progress",
        params: { progressToken: token, progress: ++sequence, message } }).catch(() => {});
      pending.add(sent);
      void sent.finally(() => pending.delete(sent));
    } catch { /* A disconnected observer must not fail a worker turn. */ }
  };
  return { onProgress, async close(): Promise<void> {
    closed = true;
    if (pending.size) await Promise.race([Promise.allSettled(pending), delay(50, undefined, { ref: false })]);
  } };
}

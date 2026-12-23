import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function isDeadState(state: string | undefined): boolean {
  return state === "Z" || state === "X" || state === "x";
}

let bootId: string | null | undefined;

function readBootId(): string | null {
  if (bootId === undefined) {
    try { bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null; }
    catch { bootId = null; }
  }
  return bootId;
}

function processStat(pid: number | string): string[] {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const end = stat.lastIndexOf(") ");
  return end < 0 ? [] : stat.slice(end + 2).split(" ");
}

function processIdentity(fields: string[]): string | undefined {
  const startTime = fields[19];
  const boot = readBootId();
  return boot && /^\d+$/.test(startTime ?? "") ? `${boot}:${startTime}` : undefined;
}

export function readProcessIdentity(pid: number | undefined): string | undefined {
  if (process.platform !== "linux" || !pid || pid <= 0 || !Number.isSafeInteger(pid)) return undefined;
  try { return processIdentity(processStat(pid)); }
  catch { return undefined; }
}

function differentBoot(expectedIdentity: string | undefined): boolean {
  const boot = expectedIdentity && readBootId();
  return Boolean(boot && !expectedIdentity!.startsWith(`${boot}:`));
}

/** EPERM means the process exists but belongs to another user. Linux zombies are treated as dead. */
export function isProcessAlive(pid: number | undefined, expectedIdentity?: string): boolean {
  if (!pid || !Number.isSafeInteger(pid)) return false;
  const linuxPid = pid > 0 && process.platform === "linux";
  if (linuxPid && differentBoot(expectedIdentity)) return false;
  let permissionDenied = false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
    permissionDenied = true;
  }
  if (linuxPid) {
    try {
      const fields = processStat(pid);
      if (isDeadState(fields[0])) return false;
      const identity = expectedIdentity && processIdentity(fields);
      if (identity && identity !== expectedIdentity) return false;
    } catch (err) {
      if (!permissionDenied && (err as NodeJS.ErrnoException).code === "ENOENT") return false;
    }
  }
  return true;
}

export function isProcessGroupAlive(pgid: number | undefined, expectedIdentity?: string): boolean {
  if (!pgid || !Number.isSafeInteger(pgid) || pgid <= 0) return false;
  const linux = process.platform === "linux";
  if (linux && differentBoot(expectedIdentity)) return false;
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (!linux) return true;
  const leader = expectedIdentity && readProcessIdentity(pgid);
  const replacementStart = leader && leader !== expectedIdentity ? Number(leader.split(":")[1]) : Infinity;
  if (replacementStart === Infinity && isProcessAlive(pgid, expectedIdentity)) return true;
  const expectedStart = expectedIdentity ? Number(expectedIdentity.split(":")[1]) : 0;

  let pids: string[];
  try { pids = fs.readdirSync("/proc"); }
  catch { return replacementStart === Infinity; }

  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const fields = processStat(pid);
      const start = Number(fields[19]);
      if (Number(fields[2]) === pgid && !isDeadState(fields[0]) && start >= expectedStart && start < replacementStart) return true;
    } catch { /* The process may have exited during the scan. */ }
  }
  return false;
}

interface Owner {
  pid: number;
  pid_identity?: string;
  worker_pid?: number;
  worker_identity?: string;
  token: string;
}

export interface FileLock {
  readonly file: string;
  readonly token: string;
  setWorkerPid(pid: number | undefined): void;
  transferTo(pid: number): void;
  release(): void;
}

function readLockOwner(file: string): Owner | undefined {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as Owner; }
  catch { return undefined; }
}

function writeLockOwner(file: string, owner: Owner): void {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* Preserve the original write error. */ }
    throw err;
  }
}

function makeLockHandle(file: string, owner: Owner): FileLock {
  return {
    file,
    token: owner.token,
    setWorkerPid(pid) {
      if (readLockOwner(file)?.token !== owner.token) throw new Error(`Lost ownership of ${file}`);
      const update = { worker_pid: pid, worker_identity: readProcessIdentity(pid) };
      writeLockOwner(file, { ...owner, ...update });
      Object.assign(owner, update);
    },
    transferTo(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid transfer pid for ${file}`);
      if (readLockOwner(file)?.token !== owner.token) throw new Error(`Lost ownership of ${file}`);
      const update = { pid, pid_identity: readProcessIdentity(pid) };
      writeLockOwner(file, { ...owner, ...update });
      Object.assign(owner, update);
    },
    release() {
      const current = readLockOwner(file);
      if (current?.token !== owner.token) return;
      if (current.pid === process.pid) unlinkIfPresent(file);
      else {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (stat) moveLock(file, stat, owner.token, makeOwner());
      }
    },
  };
}

/** Adopt an exclusive lease transferred from a parent process to a detached job runner. */
export function adoptFileLock(file: string, token: string): FileLock {
  const current = readLockOwner(file);
  if (!current || current.token !== token) {
    throw new Error(`Cannot adopt lock ${file}: ownership token mismatch`);
  }
  const owner: Owner = { ...current, pid: process.pid, pid_identity: readProcessIdentity(process.pid) };
  writeLockOwner(file, owner);
  return makeLockHandle(file, owner);
}

function unlinkIfPresent(file: string): void {
  try { fs.unlinkSync(file); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}

function makeOwner(): Owner {
  return { pid: process.pid, pid_identity: readProcessIdentity(process.pid), token: crypto.randomUUID() };
}

function lockMovePending(file: string): boolean {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.stale.`;
  return fs.readdirSync(dir).some((name) => {
    if (!name.startsWith(prefix) || !name.endsWith(".moving")) return false;
    const owner = readLockOwner(path.join(dir, name));
    return owner !== undefined && isProcessAlive(owner.pid, owner.pid_identity);
  });
}

function moveLock(file: string, stat: fs.Stats, token: string | undefined, owner: Owner): boolean {
  const tombstone = `${file}.stale.${owner.token}`;
  const moving = `${tombstone}.moving`;
  writeLockOwner(moving, owner);
  try {
    const current = fs.statSync(file, { throwIfNoEntry: false });
    if (current?.ino !== stat.ino || current.dev !== stat.dev || readLockOwner(file)?.token !== token) return false;
    try { fs.renameSync(file, tombstone); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    const moved = fs.statSync(tombstone);
    if (moved.ino === stat.ino && moved.dev === stat.dev && readLockOwner(tombstone)?.token === token) {
      unlinkIfPresent(tombstone);
      return true;
    }
    try {
      fs.linkSync(tombstone, file);
      unlinkIfPresent(tombstone);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    return false;
  } finally {
    unlinkIfPresent(moving);
  }
}

function tryCreateLock(file: string, owner: Owner): boolean {
  let fd: number;
  try { fd = fs.openSync(file, "wx", 0o600); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try { fs.writeFileSync(fd, JSON.stringify(owner)); }
  finally { fs.closeSync(fd); }
  if (lockMovePending(file)) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat) moveLock(file, stat, owner.token, makeOwner());
    return false;
  }
  return readLockOwner(file)?.token === owner.token;
}

function isStaleLock(stat: fs.Stats, owner: Owner | undefined): boolean {
  if (owner) {
    return Number.isSafeInteger(owner.pid) && !isProcessAlive(owner.pid, owner.pid_identity) &&
      !isProcessAlive(owner.worker_pid, owner.worker_identity) && !isProcessGroupAlive(owner.worker_pid, owner.worker_identity);
  }
  return Date.now() - stat.mtimeMs > 30_000;
}

function tryAcquireReclaimGuard(file: string, owner: Owner): boolean {
  if (tryCreateLock(file, owner)) return true;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return tryCreateLock(file, owner);
  const previous = readLockOwner(file);
  if (previous && Number.isSafeInteger(previous.pid) && previous.pid > 0) {
    if (isProcessAlive(previous.pid, previous.pid_identity)) return false;
  } else if (Date.now() - stat.mtimeMs <= 5000) return false;
  return !lockMovePending(file) && moveLock(file, stat, previous?.token, owner) && tryCreateLock(file, owner);
}

/** An exclusive, cross-process lease; live detached workers retain ownership after a crash. */
export function acquireFileLock(file: string, timeoutMs = 5000): FileLock {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const reclaimFile = `${file}.reclaim`;
  for (;;) {
    const owner = makeOwner();
    if (tryCreateLock(file, owner)) return makeLockHandle(file, owner);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    const previous = readLockOwner(file);
    if (!stat && tryCreateLock(file, owner)) return makeLockHandle(file, owner);
    if (stat && isStaleLock(stat, previous) && tryAcquireReclaimGuard(reclaimFile, owner)) {
      try {
        if (readLockOwner(reclaimFile)?.token === owner.token &&
            moveLock(file, stat, previous?.token, owner) && tryCreateLock(file, owner)) return makeLockHandle(file, owner);
      } finally {
        if (readLockOwner(reclaimFile)?.token === owner.token) unlinkIfPresent(reclaimFile);
      }
    }
    if (Date.now() >= deadline) throw new Error(`Resource is busy (lock: ${file})`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

export function withFileLock<T>(file: string, action: () => T): T {
  const lock = acquireFileLock(file);
  try { return action(); }
  finally { lock.release(); }
}

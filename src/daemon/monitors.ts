import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, fstatSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { home } from "../paths.js";
import type { Store } from "../store/store.js";
import type { Monitor } from "../store/types.js";
import { sandboxLaunch } from "../runtime/sandbox.js";
import { lowerPriority } from "../runtime/priority.js";

export interface MonitorEvents {
  /** The monitor fired: wake the agent with this output. */
  fire(agent: string, m: Monitor, output: string): void;
  /** The monitor keeps failing: tell the agent so it can fix or remove it. */
  failing(agent: string, m: Monitor, detail: string): void;
  log(line: string): void;
}

interface Running {
  agent: string;
  id: string;
  proc?: ChildProcess;
  timer?: NodeJS.Timeout;
  restartTimer?: NodeJS.Timeout;
  cooldownTimer?: NodeJS.Timeout;
  /** Lines held back during a cooldown, delivered together when it ends. */
  held: string[];
  stopped: boolean;
  /** The agent's protected and hidden paths; watches run under the same rules as its sessions. */
  protect?: string[];
  hide?: string[];
  /** When it last woke the agent, and its cooldown: kept here so a burst of lines is judged at once, not after a file read. */
  lastFiredAt: number;
  cooldownMs: number;
  /** A background job's process group (its pid), when it's one. */
  jobPid?: number;
}

const RUN_TIMEOUT_MS = 2 * 60_000;
const MAX_HELD_LINES = 200;
const FAILURES_BEFORE_REPORT = 3;
/** The longest delay a Node timer can hold (about 24.8 days); a longer one fires at once, over and over. */
const MAX_DELAY_MS = 2 ** 31 - 1;
const delay = (ms: number) => Math.min(MAX_DELAY_MS, Math.max(0, ms));

/**
 * Runs agents' monitor scripts without any model. Long-running scripts: each printed line is an event.
 * Repeating scripts: run on a schedule, fire when output changes (the first run only sets the baseline).
 */
const pidFile = () => join(home(), "monitor-pids.json");

/**
 * Long-running monitor processes, by process group, with the command each runs, so a crashed daemon's
 * leftovers can be cleaned up without ever touching a process that merely reused the number.
 */
const livePids = new Map<number, string>();
function savePids() {
  try {
    writeFileSync(pidFile(), JSON.stringify([...livePids].map(([pid, cmd]) => ({ pid, cmd }))));
  } catch {}
}

/** The command line of a running process, or null if there is none. */
function commandOf(pid: number): string | null {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 }).trim() || null;
  } catch {
    return null;
  }
}

/** Kill monitor processes left behind by a previous daemon that didn't shut down cleanly. */
export function reapStaleMonitors(): number {
  let saved: { pid: number; cmd: string }[] = [];
  try {
    const raw = JSON.parse(readFileSync(pidFile(), "utf8"));
    saved = Array.isArray(raw) ? raw.filter((x) => x && typeof x.pid === "number" && typeof x.cmd === "string") : [];
  } catch {}
  let n = 0;
  for (const { pid, cmd } of saved) {
    // Only if that pid is still our shell running that exact watch.
    const now = commandOf(pid);
    if (!now || !now.includes("/bin/sh -c") || !now.includes(cmd.slice(0, 200))) continue;
    try {
      process.kill(-pid, "SIGKILL");
      n++;
    } catch {}
  }
  livePids.clear();
  savePids();
  return n;
}

export class MonitorRunner {
  private running = new Map<string, Running>();

  constructor(
    private readonly ev: MonitorEvents,
    private readonly storeFor: (agent: string) => Store,
    private readonly cwdFor: (agent: string) => string,
    private readonly sandboxFor: (agent: string) => Promise<{ protect: string[]; hide: string[] }> = async () => ({ protect: [], hide: [] }),
  ) {}

  private key(agent: string, id: string) {
    return `${agent}/${id}`;
  }

  async startAll(agent: string): Promise<void> {
    for (const m of await this.storeFor(agent).monitors()) if (m.status !== "removed") this.start(agent, m.id);
  }

  start(agent: string, id: string): void {
    const k = this.key(agent, id);
    if (this.running.has(k)) return;
    const r: Running = { agent, id, held: [], stopped: false, lastFiredAt: 0, cooldownMs: 0 };
    this.running.set(k, r);
    void Promise.all([this.storeFor(agent).monitors(), this.sandboxFor(agent).catch(() => ({ protect: [] as string[], hide: [] as string[] }))]).then(([ms, sb]) => {
      r.protect = sb.protect;
      r.hide = sb.hide;
      const m = ms.find((x) => x.id === id);
      if (!m || r.stopped) return this.running.delete(k);
      r.lastFiredAt = m.lastFiredAt ? new Date(m.lastFiredAt).getTime() : 0;
      r.cooldownMs = m.cooldownMs;
      if (m.job) this.startJob(r, m);
      else if (m.everyMs) this.startRepeating(r, m);
      else this.startLong(r, m);
    });
  }

  /**
   * Stop watching. A background job's process keeps running unless killJob: only a cancel, or the agent
   * being stopped, ends it (an Overtime restart or a settings change just picks it up again).
   */
  stop(agent: string, id: string, killJob = false): void {
    const k = this.key(agent, id);
    const r = this.running.get(k);
    if (!r) return;
    r.stopped = true;
    if (r.timer) clearInterval(r.timer);
    if (r.restartTimer) clearTimeout(r.restartTimer);
    if (r.cooldownTimer) clearTimeout(r.cooldownTimer);
    if (r.proc && r.proc.exitCode === null) killTree(r.proc);
    if (killJob && r.jobPid) {
      try {
        process.kill(-r.jobPid, "SIGTERM");
      } catch {}
    }
    this.running.delete(k);
  }

  stopAgent(agent: string, killJobs = false): void {
    for (const r of [...this.running.values()]) if (r.agent === agent) this.stop(agent, r.id, killJobs);
  }

  stopAll(): void {
    for (const r of [...this.running.values()]) this.stop(r.agent, r.id);
    // Everything was just killed: nothing is left for a later daemon to reap.
    livePids.clear();
    savePids();
  }

  private async current(r: Running): Promise<Monitor | null> {
    return (await this.storeFor(r.agent).monitors()).find((m) => m.id === r.id && m.status !== "removed") ?? null;
  }

  /** Fire now, or hold the output until the cooldown ends so a noisy monitor can't wake the agent constantly. */
  // Decided without waiting on anything: lines that arrive together go out together, in one wake-up.
  private deliver(r: Running, lines: string[]): void {
    if (r.stopped) return;
    r.held.push(...lines);
    if (r.held.length > MAX_HELD_LINES) r.held = r.held.slice(-MAX_HELD_LINES);
    if (r.cooldownTimer) return;
    const wait = r.lastFiredAt ? r.cooldownMs - (Date.now() - r.lastFiredAt) : 0;
    r.cooldownTimer = setTimeout(() => void this.flush(r), delay(wait));
  }

  private async flush(r: Running): Promise<void> {
    r.cooldownTimer = undefined;
    const out = r.held.join("\n");
    r.held = [];
    if (!out || r.stopped) return;
    // Set before anything is awaited, so lines arriving meanwhile wait for the cooldown.
    r.lastFiredAt = Date.now();
    if (!(await this.current(r))) return;
    const fresh = await this.storeFor(r.agent).patchMonitor(r.id, { lastFiredAt: new Date(r.lastFiredAt).toISOString(), failures: 0, status: "active" });
    if (fresh && !r.stopped) this.ev.fire(r.agent, fresh, out);
  }

  private async failed(r: Running, detail: string): Promise<void> {
    const store = this.storeFor(r.agent);
    const m = await this.current(r);
    if (!m) return;
    const failures = m.failures + 1;
    const patched = await store.patchMonitor(r.id, { failures, status: failures >= FAILURES_BEFORE_REPORT ? "failing" : m.status });
    this.ev.log(`[${r.agent}] monitor ${r.id} failed (${failures}): ${detail.slice(0, 300)}`);
    if (patched && failures === FAILURES_BEFORE_REPORT) this.ev.failing(r.agent, patched, detail);
  }

  private startLong(r: Running, m: Monitor): void {
    const run = () => {
      if (r.stopped) return;
      const started = Date.now();
      const l = launch(m.run, r.protect, r.hide);
      // Can't start: a failure like any other, retried with the same back-off (and reported at the third).
      if ("error" in l) return void this.failed(r, l.error).then(restart);
      const proc = spawn(l.command, l.args, { cwd: this.cwdFor(r.agent), stdio: ["ignore", "pipe", "pipe"], detached: true });
      lowerPriority(proc.pid);
      r.proc = proc;
      if (proc.pid) {
        livePids.set(proc.pid, m.run);
        savePids();
      }
      let stderr = "";
      proc.stderr?.on("data", (c) => (stderr = (stderr + c.toString()).slice(-2000)));
      const rl = createInterface({ input: proc.stdout! });
      rl.on("line", (line) => {
        if (line.trim()) this.deliver(r, [line]);
      });
      proc.on("error", (e) => void this.failed(r, `could not start: ${e.message}`));
      proc.on("exit", (code, sig) => {
        rl.close();
        if (proc.pid) {
          livePids.delete(proc.pid);
          savePids();
        }
        if (r.stopped) return;
        const ranFor = Date.now() - started;
        // A long-running monitor that exits is restarted. Quick exits count as failures and back off.
        // The failure is counted before the back-off is worked out from it.
        const counted = ranFor < 30_000 || code !== 0 ? this.failed(r, `exited (${sig ?? code}) after ${Math.round(ranFor / 1000)}s. ${stderr.trim()}`) : Promise.resolve();
        void counted.then(restart);
      });
    };
    // A long-running monitor that stops is started again, backing off the more it fails.
    const restart = async () => {
      const cur = await this.current(r);
      if (!cur || r.stopped) return;
      r.restartTimer = setTimeout(run, Math.min(30 * 60_000, 5_000 * 2 ** Math.min(8, cur.failures)));
    };
    run();
  }

  /**
   * A background job: its command runs once in its own process group, writing to its log, with its exit
   * code written when it ends, so it outlives turns and Overtime itself. Followed by reading the log:
   * lines matching \`on\` wake the agent, and its end does, with the exit code and the last lines.
   */
  private startJob(r: Running, m: Monitor): void {
    const job = m.job!;
    const store = this.storeFor(r.agent);
    const on = job.on ? safeRegex(job.on) : null;
    if (!job.pid) {
      mkdirSync(dirname(job.log), { recursive: true });
      // The exit code is written by the shell that ran it, so it's known even if Overtime wasn't running then.
      // In a subshell, so an \`exit\` in it still leaves the code to be written.
      const wrapped = `(\n${m.run}\n) > ${shq(job.log)} 2>&1 < /dev/null; echo $? > ${shq(job.exitFile)}`;
      const l = launch(wrapped, r.protect, r.hide);
      if ("error" in l) return void this.endJob(r, m, `couldn't start: ${l.error}`);
      const proc = spawn(l.command, l.args, { cwd: this.cwdFor(r.agent), stdio: "ignore", detached: true });
      lowerPriority(proc.pid);
      proc.unref();
      proc.on("error", (e) => void this.endJob(r, m, `couldn't start: ${e.message}`));
      job.pid = proc.pid ?? null;
      job.startedAt = new Date().toISOString();
      void store.patchMonitor(r.id, { job: { ...job } });
    }
    r.jobPid = job.pid ?? undefined;
    let offset = job.offset;
    let partial = "";
    let busy = false;
    const poll = async () => {
      if (busy || r.stopped) return;
      busy = true;
      try {
        const chunk = readFrom(job.log, offset);
        if (chunk.length) {
          offset += chunk.length;
          const text = partial + chunk.toString("utf8");
          const lines = text.split("\n");
          partial = lines.pop() ?? "";
          const hits = on ? lines.filter((x) => x.trim() && on.test(x)) : [];
          if (hits.length) this.deliver(r, hits);
          await store.patchMonitor(r.id, { job: { ...job, offset: offset - Buffer.byteLength(partial) } });
        }
        if (existsSync(job.exitFile)) {
          const code = readFileSync(job.exitFile, "utf8").trim();
          return void (await this.endJob(r, m, `finished (exit ${code || "?"})`));
        }
        if (job.pid && !alive(job.pid)) {
          // Gone without writing its exit code: killed, or the Mac restarted. Look once more, then say so.
          await new Promise((res) => setTimeout(res, 1_000));
          if (!existsSync(job.exitFile)) return void (await this.endJob(r, m, "stopped before it finished (killed, or the computer restarted)"));
        }
      } finally {
        busy = false;
      }
    };
    r.timer = setInterval(() => void poll(), 2_000);
    void poll();
  }

  /** A job ended: wake the agent at once with how it ended and its last lines, then it's done. */
  private async endJob(r: Running, m: Monitor, how: string): Promise<void> {
    if (r.stopped) return;
    if (r.timer) clearInterval(r.timer);
    if (r.cooldownTimer) clearTimeout(r.cooldownTimer);
    r.cooldownTimer = undefined;
    const job = m.job!;
    const started = job.startedAt ? new Date(job.startedAt).getTime() : NaN;
    const took = Number.isFinite(started) ? ` after ${humanMs(Date.now() - started)}` : "";
    const tail = lastLines(job.log, 20);
    const held = r.held.length ? `\nMatching lines since the last wake-up:\n${r.held.join("\n")}` : "";
    r.held = [];
    const out = `Job ${how}${took}.${held}\nLast lines of its output:\n${tail || "(no output)"}\nFull output: ${job.log}`;
    r.lastFiredAt = Date.now();
    const fresh = await this.storeFor(r.agent).patchMonitor(r.id, { lastFiredAt: new Date(r.lastFiredAt).toISOString(), status: "removed" });
    r.stopped = true;
    this.running.delete(this.key(r.agent, r.id));
    if (fresh) this.ev.fire(r.agent, fresh, out);
  }

  private startRepeating(r: Running, m: Monitor): void {
    let busy = false;
    const tick = async () => {
      if (busy || r.stopped) return;
      busy = true;
      try {
        const { code, stdout, stderr } = await runOnce(m.run, this.cwdFor(r.agent), RUN_TIMEOUT_MS, r.protect, r.hide);
        if (r.stopped) return;
        if (code !== 0) {
          await this.failed(r, `exit ${code}. ${stderr.trim() || stdout.trim()}`.slice(0, 1000));
          return;
        }
        const cur = await this.current(r);
        if (!cur) return;
        const out = stdout.trim();
        if (cur.lastOutput === null) {
          await this.storeFor(r.agent).patchMonitor(r.id, { lastOutput: out, failures: 0, status: "active" });
          return;
        }
        if (out !== cur.lastOutput) {
          await this.storeFor(r.agent).patchMonitor(r.id, { lastOutput: out, failures: 0, status: "active" });
          this.deliver(r, [out || "(output is now empty)"]);
        } else if (cur.failures) {
          await this.storeFor(r.agent).patchMonitor(r.id, { failures: 0, status: "active" });
        }
      } finally {
        busy = false;
      }
    };
    void tick();
    r.timer = setInterval(() => void tick(), delay(m.everyMs!));
  }
}

function killTree(p: ChildProcess): void {
  const sig = (s: NodeJS.Signals) => {
    try {
      if (p.pid) process.kill(-p.pid, s);
    } catch {
      try {
        p.kill(s);
      } catch {}
    }
  };
  sig("SIGTERM");
  setTimeout(() => sig("SIGKILL"), 2000).unref();
}

/** A watch's shell, with the agent's protected paths read-only. Protection that can't be enforced is an error, never a silent bypass. */
function launch(cmd: string, protect: string[] = [], hide: string[] = []): { command: string; args: string[] } | { error: string } {
  const l = sandboxLaunch("/bin/sh", ["-c", cmd], protect, hide);
  return !protect.length || l.sandboxed ? l : { error: `Can't protect the paths in your settings: ${l.why}` };
}

function runOnce(cmd: string, cwd: string, timeoutMs: number, protect?: string[], hide?: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const l = launch(cmd, protect, hide);
    if ("error" in l) return resolve({ code: 126, stdout: "", stderr: l.error });
    const p = spawn(l.command, l.args, { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    lowerPriority(p.pid);
    let stdout = "";
    let stderr = "";
    p.stdout?.on("data", (c) => (stdout = (stdout + c.toString()).slice(-200_000)));
    p.stderr?.on("data", (c) => (stderr = (stderr + c.toString()).slice(-20_000)));
    const t = setTimeout(() => killTree(p), timeoutMs);
    p.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: 127, stdout, stderr: e.message });
    });
    p.on("exit", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** Single-quoted for the shell. */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A regex from an agent; one that doesn't compile matches its text literally. */
export function safeRegex(src: string): RegExp {
  try {
    return new RegExp(src);
  } catch {
    return new RegExp(src.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  }
}

/** Whether a process (group leader) is still there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** What's been added to a file since an offset (empty if nothing, or no file yet). */
function readFrom(file: string, offset: number): Buffer {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (size <= offset) return Buffer.alloc(0);
    const n = Math.min(size - offset, 4 * 1024 * 1024);
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, offset);
    return buf;
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The last lines of a file (reading only its end). */
function lastLines(file: string, n: number): string {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8").replace(/\s+$/, "").split("\n").slice(-n).join("\n");
  } catch {
    return "";
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function humanMs(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

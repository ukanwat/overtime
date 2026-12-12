import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeHome, until } from "./helpers.js";

// Background jobs (wake run=…): a command that outlives the agent's turns and Overtime itself, waking the
// agent on the lines it asked about and when it ends.
const home = fakeHome();
const { Store } = await import("../src/store/store.js");
const { MonitorRunner } = await import("../src/daemon/monitors.js");

function rig(agent: string) {
  const dir = join(home, "agents", agent);
  mkdirSync(dir, { recursive: true });
  const store = new Store(agent);
  const fired: string[] = [];
  const runner = new MonitorRunner({ fire: (_a, _m, out) => void fired.push(out), failing: () => {}, log: () => {} }, () => store, () => dir);
  return { store, runner, fired, dir };
}

async function job(store: InstanceType<typeof Store>, dir: string, run: string, on: string | null, cooldownMs = 0) {
  const m = await store.addMonitor({ run, everyMs: null, why: "test job", cooldownMs });
  const log = join(dir, ".overtime", "jobs", `${m.id}.log`);
  await store.patchMonitor(m.id, { job: { on, log, exitFile: `${log}.exit`, pid: null, offset: 0, startedAt: null } });
  return { id: m.id, log };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("background jobs", () => {
  const runners: { stopAll(): void }[] = [];
  afterEach(() => {
    for (const r of runners.splice(0)) r.stopAll();
  });

  it("wakes the agent on matching lines only, then once at the end with its exit code and last lines, and is done", async () => {
    const { store, runner, fired, dir } = rig("sweeper");
    runners.push(runner);
    const { id, log } = await job(store, dir, "echo starting; echo 'progress 50%'; sleep 1; echo noise; echo 'ERROR one domain failed'; sleep 1; echo all done; exit 3", "progress|ERROR");
    runner.start("sweeper", id);
    await until(async () => (fired.some((f) => f.startsWith("Job finished")) ? true : null), 20_000, "job ended");
    const lines = fired.filter((f) => !f.startsWith("Job ")).join("\n");
    expect(lines).toContain("progress 50%");
    expect(lines).toContain("ERROR one domain failed");
    expect(lines).not.toContain("noise");
    const end = fired.find((f) => f.startsWith("Job finished"))!;
    expect(end).toMatch(/exit 3/);
    expect(end).toContain("all done");
    expect(end).toContain(log);
    expect(readFileSync(log, "utf8")).toContain("noise"); // the whole output is kept
    expect((await store.monitors()).find((m) => m.id === id)?.status).toBe("removed");
  });

  it("keeps running when Overtime stops, and a new Overtime picks it up and reports its end", async () => {
    const a = rig("survivor");
    const { id } = await job(a.store, a.dir, "echo before; sleep 3; echo after", "before|after");
    a.runner.start("survivor", id);
    await until(async () => (a.fired.some((f) => f.includes("before")) ? true : null), 10_000, "first line");
    const pid = (await a.store.monitors()).find((m) => m.id === id)!.job!.pid!;
    a.runner.stopAll(); // Overtime stopping (an update, a restart)
    expect(alive(pid)).toBe(true);
    const b = rig("survivor");
    runners.push(b.runner);
    await b.runner.startAll("survivor");
    await until(async () => (b.fired.some((f) => f.startsWith("Job finished")) ? true : null), 20_000, "ended after restart");
    expect(b.fired.join("\n")).toContain("after");
    expect(b.fired.filter((f) => !f.startsWith("Job ")).join("\n")).not.toContain("before"); // not delivered twice
    expect(b.fired.find((f) => f.startsWith("Job finished"))).toMatch(/exit 0/);
  });

  it("ends for good when cancelled, and says so if it was killed", async () => {
    const { store, runner, fired, dir } = rig("cancelled");
    runners.push(runner);
    const { id } = await job(store, dir, "sleep 600", null);
    runner.start("cancelled", id);
    await until(async () => (await store.monitors()).find((m) => m.id === id)?.job?.pid ?? null, 10_000, "started");
    const pid = (await store.monitors()).find((m) => m.id === id)!.job!.pid!;
    runner.stop("cancelled", id, true);
    await until(async () => (!alive(pid) ? true : null), 10_000, "killed");
    expect(fired.length).toBe(0); // a cancel is the agent's own doing: no wake-up
    // Killed from outside while watched: the agent hears it ended without finishing.
    const second = await job(store, dir, "sleep 600", null);
    runner.start("cancelled", second.id);
    await until(async () => (await store.monitors()).find((m) => m.id === second.id)?.job?.pid ?? null, 10_000, "started");
    process.kill(-(await store.monitors()).find((m) => m.id === second.id)!.job!.pid!, "SIGKILL");
    await until(async () => (fired.some((f) => /stopped before it finished/.test(f)) ? true : null), 15_000, "reported");
    expect(existsSync(second.log + ".exit")).toBe(false);
  });
});

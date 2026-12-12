import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { fakeHome, until } from "./helpers.js";

// Renaming an agent: its folder moves, the old path stays a link to it (nothing that mentions the path is
// rewritten), the old name is gone as an agent, and it carries on its conversation and its jobs.
const home = fakeHome();
const { Runtime } = await import("../src/daemon/runtime.js");
const { loadAgent, listAgents } = await import("../src/agent/agent.js");
const { paths } = await import("../src/paths.js");

const rt = new Runtime(() => {});
beforeAll(async () => rt.start());
afterAll(async () => rt.stop());

const state = async (name: string) => (await loadAgent(name)).state;
async function turn(name: string, text: string) {
  const before = (await state(name)).lastRunAt;
  await rt.send(name, text);
  await until(async () => ((await state(name)).lastRunAt !== before && (await state(name)).status === "asleep" ? true : null), 30_000, `${name} ran`);
}

describe("renaming an agent", () => {
  beforeAll(async () => {
    await rt.create("scout");
    await turn("scout", "Your job is testing.");
  });

  it("moves its folder, leaves the old path as a link to it, and retires the old name", async () => {
    const session = (await state("scout")).mainSessionId;
    await rt.renameAgent("scout", "finder");
    expect(lstatSync(paths.agent("scout")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(paths.agent("scout"))).toBe("finder");
    expect(lstatSync(paths.agent("finder")).isDirectory()).toBe(true);
    // An old path, as written anywhere, still reaches its files.
    expect(readFileSync(join(paths.agent("scout"), "AGENT.md"), "utf8")).toBe(readFileSync(join(paths.agent("finder"), "AGENT.md"), "utf8"));
    expect((await listAgents()).map((a) => a.name)).toEqual(["finder"]);
    await expect(loadAgent("scout")).rejects.toThrow(/No agent called "scout"/);
    // Its history and session came along.
    expect((await state("finder")).mainSessionId).toBe(session);
    expect((await rt.store("finder").messages()).some((m: any) => m.text === "Your job is testing.")).toBe(true);
  });

  it("carries on its conversation under the new name, told it was renamed", async () => {
    const session = (await state("finder")).mainSessionId;
    await turn("finder", "carry on");
    expect((await state("finder")).mainSessionId).toBe(session);
    const delivered = readFileSync(join(paths.meta("finder"), "inbox-delivered.jsonl"), "utf8");
    expect(delivered).toContain("You were renamed from scout to finder");
  });

  it("can be renamed again, with every old path pointing straight at the current folder", async () => {
    await rt.renameAgent("finder", "tracker");
    expect(readlinkSync(paths.agent("scout"))).toBe("tracker");
    expect(readlinkSync(paths.agent("finder"))).toBe("tracker");
    expect(existsSync(join(paths.agent("scout"), "AGENT.md"))).toBe(true);
    expect((await listAgents()).map((a) => a.name)).toEqual(["tracker"]);
  });

  it("won't give a retired name to anyone, or rename onto an existing agent", async () => {
    await rt.create("other");
    await expect(rt.renameAgent("other", "scout")).rejects.toThrow(/was another agent's name/);
    await expect(rt.newAgent("finder")).rejects.toThrow(/was another agent's name/);
    await expect(rt.renameAgent("other", "tracker")).rejects.toThrow(/already exists/);
    await expect(rt.renameAgent("scout", "anything")).rejects.toThrow(/No agent called "scout"/);
  });

  it("keeps its background jobs running, and their end reaches it under the new name", async () => {
    const store = rt.store("tracker");
    const m = await store.addMonitor({ run: "sleep 3; echo swept", everyMs: null, why: "sweep", cooldownMs: 0 });
    const log = join(paths.meta("tracker"), "jobs", `${m.id}.log`);
    await store.patchMonitor(m.id, { job: { on: null, log, exitFile: `${log}.exit`, pid: null, offset: 0, startedAt: null } });
    rt.startMonitor("tracker", m.id);
    await until(async () => (await store.monitors()).find((x) => x.id === m.id)?.job?.pid ?? null, 10_000, "job started");
    await rt.renameAgent("tracker", "sweeper");
    await until(async () => (readFileSync(join(paths.meta("sweeper"), "inbox-delivered.jsonl"), "utf8").includes("Job finished (exit 0)") || (await rt.store("sweeper").inbox()).some((i: any) => /Job finished \(exit 0\)/.test(i.text)) ? true : null), 30_000, "job end reached the new name");
    // The job's end woke it: let that turn finish before renaming it back.
    await until(async () => ((await state("sweeper")).status !== "working" && !(await rt.store("sweeper").inbox()).length && !(rt as any).mainRunning.has("sweeper") ? true : null), 30_000, "settled after the job");
    await rt.renameAgent("sweeper", "tracker");
  });

  it("waits until it isn't in the middle of a turn", async () => {
    await rt.send("tracker", "SLOW");
    await until(async () => ((await state("tracker")).status === "working" ? true : null), 15_000, "working");
    await expect(rt.renameAgent("tracker", "busy-one")).rejects.toThrow(/can't be renamed right now: it's in a turn/);
    await rt.stopAgent("tracker");
    await rt.startAgent?.("tracker");
  });

  it("drops its old names' links when it's archived, freeing those names", async () => {
    await until(async () => ((await state("tracker")).status !== "working" ? true : null), 30_000, "turn over");
    await rt.archive("tracker");
    expect(existsSync(paths.agent("scout"))).toBe(false);
    expect(existsSync(paths.agent("finder"))).toBe(false);
    await rt.create("scout");
    expect((await listAgents()).map((a) => a.name)).toContain("scout");
  });
});

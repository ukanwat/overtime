import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fakeHome, until } from "./helpers.js";

// A long conversation is compacted with the backend's own /compact just before its prompt cache runs out,
// while reading it is still cheap, instead of being sent again in full by the next turn.
fakeHome();
const { Runtime, idleCompactDue, CACHE_WINDOW_MS, IDLE_COMPACT_MIN_TOKENS } = await import("../src/daemon/runtime.js");
const { loadAgent, updateState } = await import("../src/agent/agent.js");
const { paths } = await import("../src/paths.js");

const H = 3600_000;
const M = 60_000;
const end = Date.parse("2026-01-01T10:00:00Z");
const idle = { status: "asleep", mainSessionId: "s1", mainSessionBackend: "claude", mainContextUsed: 400_000, lastRunAt: new Date(end).toISOString() } as any;

describe("when an idle conversation is compacted", () => {
  it("just before the cache runs out, for a long conversation on a backend whose window is known", () => {
    expect(idleCompactDue(idle, "claude", null, end + 56 * M, {})).toBe(true);
    expect(idleCompactDue(idle, "antigravity", null, end + 56 * M, {})).toBe(false); // its session is Claude's
    expect(idleCompactDue({ ...idle, mainSessionBackend: "antigravity" }, "antigravity", null, end + 56 * M, {})).toBe(true);
    expect(idleCompactDue({ ...idle, mainSessionBackend: "codex" }, "codex", null, end + 56 * M, {})).toBe(false); // window not measured
  });

  it("not too early, not once the cache has run out, and not a short conversation", () => {
    expect(idleCompactDue(idle, "claude", null, end + 40 * M, {})).toBe(false);
    expect(idleCompactDue(idle, "claude", null, end + 59.5 * M, {})).toBe(false);
    expect(idleCompactDue(idle, "claude", null, end + 3 * H, {})).toBe(false);
    expect(idleCompactDue({ ...idle, mainContextUsed: IDLE_COMPACT_MIN_TOKENS - 1 }, "claude", null, end + 56 * M, {})).toBe(false);
    expect(idleCompactDue({ ...idle, mainContextUsed: null }, "claude", null, end + 56 * M, {})).toBe(false);
  });

  it("not when a turn comes while the cache is warm, but yes for one due at its end (the default wake-up)", () => {
    expect(idleCompactDue(idle, "claude", new Date(end + 57 * M), end + 56 * M, {})).toBe(false);
    expect(idleCompactDue(idle, "claude", new Date(end + 60 * M), end + 56 * M, {})).toBe(true);
    expect(idleCompactDue(idle, "claude", new Date(end + 5 * H), end + 56 * M, {})).toBe(true);
  });

  it("once per idle spell, only while asleep, and never with OVERTIME_IDLE_COMPACT=0", () => {
    expect(idleCompactDue({ ...idle, idleCompactedAt: new Date(end + 55 * M).toISOString() }, "claude", null, end + 56 * M, {})).toBe(false);
    expect(idleCompactDue({ ...idle, idleCompactedAt: new Date(end - H).toISOString() }, "claude", null, end + 56 * M, {})).toBe(true);
    expect(idleCompactDue({ ...idle, status: "working" }, "claude", null, end + 56 * M, {})).toBe(false);
    expect(idleCompactDue(idle, "claude", null, end + 56 * M, { OVERTIME_IDLE_COMPACT: "0" })).toBe(false);
  });
});

const logs: string[] = [];
const rt = new Runtime((l) => logs.push(l));
beforeAll(async () => rt.start());
afterAll(async () => rt.stop());

const runs = (agent: string, prefix: string) => readdirSync(join(paths.meta(agent), "runs")).filter((f) => f.startsWith(prefix));
const events = (agent: string, file: string) => readFileSync(join(paths.meta(agent), "runs", file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

describe("an idle agent's conversation", () => {
  it("is compacted in its own session with /compact alone, quietly, once", async () => {
    CACHE_WINDOW_MS.fake = H;
    await rt.create("keeper");
    await rt.send("keeper", "Your job is testing.");
    await until(async () => ((await loadAgent("keeper")).state.status === "asleep" && runs("keeper", "main_").length ? true : null), 30_000, "first turn done");
    const before = (await loadAgent("keeper")).state;
    const messages = (await rt.store("keeper").messages()).length;
    // Its last turn ended 56 minutes ago with a long conversation; it next wakes in three hours.
    await rt.store("keeper").setWake(new Date(Date.now() + 3 * H), "later");
    const lastRunAt = new Date(Date.now() - 56 * M).toISOString();
    await updateState("keeper", { lastRunAt, mainContextUsed: 400_000, nextWake: new Date(Date.now() + 3 * H).toISOString() });
    await until(async () => (logs.some((l) => /\[keeper\] compacted its conversation while idle/.test(l)) ? true : null), 30_000, "compacted");
    const [run] = runs("keeper", "compact_");
    const ev = events("keeper", run);
    expect(ev.find((e) => e.event === "prompt").data.text).toBe("/compact");
    expect(ev.find((e) => e.event === "start").data.sessionId).toBe(before.mainSessionId);
    const after = (await loadAgent("keeper")).state;
    expect(after.lastRunAt).toBe(lastRunAt); // not a turn of its own: the idle clock isn't reset
    expect(after.mainContextUsed).toBe(1000); // what the backend reported after compacting
    expect((await rt.store("keeper").messages()).length).toBe(messages);
    // Once: later ticks leave it alone.
    await new Promise((r) => setTimeout(r, 12_000));
    expect(runs("keeper", "compact_").length).toBe(1);
  }, 60_000);
});

import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeHome, until } from "./helpers.js";

// The thinking level (reasoning effort): offered only as the backend offers it, applied on every session,
// and never silently dropped.
const home = fakeHome();
const { Runtime } = await import("../src/daemon/runtime.js");
const { loadAgent } = await import("../src/agent/agent.js");

const rt = new Runtime(() => {});
beforeAll(async () => rt.start());
afterAll(async () => rt.stop());

const state = async (name: string) => (await loadAgent(name)).state;
const set = (sessionId: string) => {
  const f = join(home, `.fake-thinking-${sessionId}`);
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : [];
};
async function turn(name: string, text: string) {
  const before = (await state(name)).lastRunAt;
  await rt.send(name, text);
  await until(async () => ((await state(name)).lastRunAt !== before && (await state(name)).status === "asleep" ? true : null), 30_000, `${name} ran`);
}

describe("thinking level", () => {
  beforeAll(async () => {
    await rt.create("thinker");
    await turn("thinker", "Your job is testing.");
  });

  it("lists the backend's own levels and takes one by its id or name", async () => {
    expect((await rt.thinkingLevels("fake")).map((l) => l.id)).toEqual(["low", "medium", "high"]);
    await rt.setAgentSettings("thinker", { thinking: "High" });
    expect((await loadAgent("thinker")).settings.thinking).toBe("high");
  });

  it("refuses a level the backend doesn't offer, saying which it does", async () => {
    await expect(rt.setAgentSettings("thinker", { thinking: "extreme" })).rejects.toThrow(/doesn't offer the thinking level "extreme".*low, medium, high/);
    expect((await loadAgent("thinker")).settings.thinking).toBe("high");
  });

  it("applies it on every session, a continued one too (which comes back at the default)", async () => {
    await turn("thinker", "first");
    const id = (await state("thinker")).mainSessionId!;
    expect(set(id)).toEqual(["high"]);
    await turn("thinker", "second");
    expect((await state("thinker")).mainSessionId).toBe(id);
    expect(set(id)).toEqual(["high", "high"]);
  });

  it("goes back to the backend's own level with default, and then sets nothing", async () => {
    await rt.setAgentSettings("thinker", { thinking: "default" });
    expect((await loadAgent("thinker")).settings.thinking).toBeUndefined();
    const id = (await state("thinker")).mainSessionId!;
    const n = set(id).length;
    await turn("thinker", "third");
    expect(set(id).length).toBe(n);
  });

  it("tells the person once when the backend has no thinking setting, and still runs", async () => {
    await rt.setAgentSettings("thinker", { thinking: "low" });
    writeFileSync(join(home, "no-thinking"), "1");
    try {
      await turn("thinker", "fourth");
      await turn("thinker", "fifth");
      const alerts = (await rt.store("thinker").messages()).filter((m: any) => m.kind === "alert" && /thinking level wasn't applied/.test(m.title ?? ""));
      expect(alerts.length).toBe(1);
      expect(alerts[0].text).toMatch(/no thinking level setting/);
      expect((await state("thinker")).failures ?? 0).toBe(0);
    } finally {
      rmSync(join(home, "no-thinking"), { force: true });
    }
  });
});

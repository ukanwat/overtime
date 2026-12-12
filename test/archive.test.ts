import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeHome, until } from "./helpers.js";

// Archived agents can be seen and brought back as they were; Overtime's own settings change in one place.
const home = fakeHome();
const { Runtime } = await import("../src/daemon/runtime.js");
const { loadAgent, listAgents } = await import("../src/agent/agent.js");
const { loadSettings } = await import("../src/settings.js");
const { ControlServer } = await import("../src/daemon/control.js");

const rt = new Runtime(() => {});
beforeAll(async () => rt.start());
afterAll(async () => rt.stop());

const state = async (name: string) => (await loadAgent(name)).state;

describe("archived agents", () => {
  it("are listed, and come back stopped with everything they had", async () => {
    await rt.create("keeper");
    await rt.send("keeper", "Your job is testing.");
    await until(async () => ((await state("keeper")).lastRunAt ? true : null), 30_000, "ran");
    await until(async () => ((await state("keeper")).status !== "working" ? true : null), 30_000, "settled");
    await rt.archive("keeper");
    expect((await listAgents()).map((a) => a.name)).not.toContain("keeper");
    const list = await rt.archived();
    expect(list.map((a) => a.name)).toEqual(["keeper"]);
    expect(list[0].archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const name = await rt.unarchive("keeper");
    expect(name).toBe("keeper");
    expect((await state("keeper")).status).toBe("stopped");
    expect((await rt.store("keeper").messages()).some((m: any) => m.text === "Your job is testing.")).toBe(true);
    expect(await rt.archived()).toEqual([]);
  });

  it("asks for another name when its own is taken now, and refuses a retired one", async () => {
    await rt.archive("keeper");
    await rt.create("keeper");
    await expect(rt.unarchive("keeper")).rejects.toThrow(/exists now/);
    await rt.create("tmp");
    await rt.renameAgent("tmp", "tmp2"); // "tmp" is now retired
    await expect(rt.unarchive("keeper", "tmp")).rejects.toThrow(/was another agent's name/);
    const name = await rt.unarchive("keeper", "keeper-old");
    expect(name).toBe("keeper-old");
    expect(readFileSync(join(home, "agents", "keeper-old", "AGENT.md"), "utf8")).not.toMatch(/^# keeper$/m);
    expect((await state("keeper-old")).status).toBe("stopped");
  });

  it("says plainly when there's no such archived agent", async () => {
    await expect(rt.unarchive("nobody")).rejects.toThrow(/No archived agent called "nobody"/);
    expect(existsSync(join(home, "archive"))).toBe(true);
  });
});

describe("Overtime's own settings", () => {
  it("change in one place, checked, and reach every agent that doesn't set its own", async () => {
    const c = new ControlServer(rt, () => {}, () => {});
    const m = (c as any).methods;
    expect(await m.globalSettings({})).toMatchObject({ backend: "fake", dailyBudgetUsd: 100, turnTimeoutMinutes: 180, dream: true, autoUpdate: true });
    await m.setGlobal({ dailyBudgetUsd: 25, dailyTokenBudget: 5e6, turnTimeoutMinutes: 60, dream: false, protect: ["~/Secrets"] });
    const g = await loadSettings();
    expect(g).toMatchObject({ dailyBudgetUsd: 25, dailyTokenBudget: 5e6, turnTimeoutMinutes: 60, dream: false });
    expect(g.protect).toEqual([join(process.env.HOME!, "Secrets")]);
    const { effectiveSettings } = await import("../src/agent/agent.js");
    expect((await effectiveSettings(await loadAgent("keeper"))).dailyBudgetUsd).toBe(25);
    await expect(m.setGlobal({ backend: "nope" })).rejects.toThrow(/Unknown backend "nope"/);
    await expect(m.setGlobal({ dailyBudgetUsd: -1 })).rejects.toThrow(/number of dollars/);
    await expect(m.setGlobal({ turnTimeoutMinutes: 1 })).rejects.toThrow(/5 or more/);
    await m.setGlobal({ dailyTokenBudget: null, protect: null, dream: true });
    expect(await loadSettings()).toMatchObject({ dailyTokenBudget: null, protect: [], dream: true });
  });
});

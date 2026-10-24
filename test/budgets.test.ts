import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeHome } from "./helpers.js";
import { selectedDailyLimit } from "../src/runtime/budgets.js";
import { money } from "../src/tui/style.js";
const home = fakeHome();
const baseline = readFileSync(join(home, "settings.json"), "utf8");
const { loadSettings, saveSettings } = await import("../src/settings.js");
const { Runtime } = await import("../src/daemon/runtime.js");
const { effectiveSettings, loadAgent, setSettings } = await import("../src/agent/agent.js");
const { recordTurnUsage, usageToday } = await import("../src/runtime/usage.js");
const { ControlServer } = await import("../src/daemon/control.js");
beforeEach(() => writeFileSync(join(home, "settings.json"), baseline));
const usage = { usd: 10, costReported: true, tokens: 4e6, budgetUsd: 100, budgetTokens: 20e6 };
const display = (extra = {}) => ({ spentUsd: usage.usd, costReported: true, tokensToday: usage.tokens, budgetUsd: 100, budgetTokens: 20e6, ...extra });

it("defaults missing settings to 100m without migrating explicit global/agent off or custom caps", async () => {
  expect((await loadSettings()).dailyTokenBudget).toBe(100e6);
  const rt = new Runtime(() => {}); await rt.create("default-cap");
  expect((await effectiveSettings(await loadAgent("default-cap"))).dailyTokenBudget).toBe(100e6);
  // An older settings.json saved every default, null included: that null was never a choice.
  writeFileSync(join(home, "settings.json"), JSON.stringify({ ...JSON.parse(baseline), dailyTokenBudget: null }));
  expect((await loadSettings()).dailyTokenBudget).toBe(100e6);
  expect((await effectiveSettings(await loadAgent("default-cap"))).dailyTokenBudget).toBe(100e6);
  await saveSettings({ ...(await loadSettings()), dailyTokenBudget: null });
  expect((await loadSettings()).dailyTokenBudget).toBe(null);
  for (const cap of [null, 7e6]) {
    writeFileSync(join(home, "settings.json"), JSON.stringify({ ...JSON.parse(baseline), settingsVersion: 2, dailyTokenBudget: cap }));
    expect((await loadSettings()).dailyTokenBudget).toBe(cap);
    expect((await effectiveSettings(await loadAgent("default-cap"))).dailyTokenBudget).toBe(cap);
  }
  await setSettings("default-cap", { dailyTokenBudget: null });
  expect((await effectiveSettings(await loadAgent("default-cap"))).dailyTokenBudget).toBe(null);
  await setSettings("default-cap", { dailyTokenBudget: 1e9 });
  expect((await effectiveSettings(await loadAgent("default-cap"))).dailyTokenBudget).toBe(1e9);
});

it("selects by utilization, preserves known mixed-backend spend, and excludes unreported cost", () => {
  expect(selectedDailyLimit(usage)).toMatchObject({ kind: "tokens", fraction: .2 });
  expect(selectedDailyLimit({ ...usage, usd: 75 })).toMatchObject({ kind: "usd", fraction: .75 });
  expect(selectedDailyLimit({ ...usage, usd: 999, costReported: false })).toMatchObject({ kind: "tokens", fraction: .2 });
  expect(selectedDailyLimit({ ...usage, usd: 0, budgetUsd: 0 })).toMatchObject({ kind: "usd", fraction: Infinity });
  expect(selectedDailyLimit({ ...usage, budgetTokens: null, costReported: false })).toBeNull();
  expect(selectedDailyLimit({ ...usage, budgetTokens: 0, costReported: false })).toBeNull();
  expect(selectedDailyLimit({ ...usage, budgetUsd: NaN, tokensReported: false })).toBeNull();
});

it("renders a labeled static bar, clamps overshoot, and never fabricates unknown utilization", () => {
  expect(money(display(), true)).toBe("[━━······] Tokens 4m/20m 20% today");
  expect(money(display({ spentUsd: 75 }), true)).toContain("$75.00/$100 75% today");
  expect(money(display({ costReported: false, budgetTokens: null }))).toBe("Tokens 4m today · no token cap");
  expect(money(display({ costReported: false, tokensReported: false }))).toBe("Tokens unknown/20m today");
  expect(money(display({ costReported: false, tokensReported: false, budgetTokens: null }))).not.toContain("0%");
  expect(money(display({ tokensToday: 30e6 }), true)).toBe("[━━━━━━━━] Tokens 30m/20m 150% today");
  expect(money(display({ spentUsd: 0, budgetUsd: 0 }), true)).toContain("$0.00/$0 limit reached");
  expect(money(display(), true, 28)).toBe("Tokens 4m/20m 20% today");
});

it("suppresses the no-cost alert while capped, but explains explicit off only once", async () => {
  const rt = new Runtime(() => {}); await rt.create("no-cost-cap");
  await (rt as any).noCostNotice("no-cost-cap", "codex");
  expect((await rt.store("no-cost-cap").messages()).filter((m) => m.kind === "alert")).toHaveLength(0);
  expect((await loadAgent("no-cost-cap")).state.noCostNoticeFor).toBeUndefined();
  await setSettings("no-cost-cap", { dailyTokenBudget: null });
  await (rt as any).noCostNotice("no-cost-cap", "codex");
  await (rt as any).noCostNotice("no-cost-cap", "codex");
  const alerts = (await rt.store("no-cost-cap").messages()).filter((m) => m.kind === "alert");
  expect(alerts).toHaveLength(1); expect(alerts[0].urgent).toBe(true);
  expect(alerts[0].text).toContain("tokens=100m");
});

it("enforces both caps and propagates effective caps/report availability into control summaries/defaults", async () => {
  const rt = new Runtime(() => {}); await rt.create("ledger-cap");
  const row = { kind: "main", sessionId: "scratch", context: null, backend: "codex", sessionCostUsd: null };
  await recordTurnUsage("ledger-cap", { ...row, runId: "unreported", tokens: null });
  expect((await usageToday("ledger-cap")).tokensReported).toBe(false);
  await recordTurnUsage("ledger-cap", { ...row, runId: "tokens", tokens: { input: 4e6, output: 0, cacheRead: 0, cacheWrite: 0, total: 4e6 } });
  await recordTurnUsage("ledger-cap", { ...row, backend: "claude", sessionId: "old-claude", runId: "known-cost", sessionCostUsd: 90, tokens: null });
  const c = new ControlServer(rt, () => {}, () => {});
  expect(await c.summary("ledger-cap")).toMatchObject({ budgetTokens: 100e6, tokensReported: true, costReported: true, spentUsd: 90, tokensToday: 4e6 });
  expect(await (c as any).methods.defaults({})).toMatchObject({ dailyTokenBudget: 100e6 });
  expect(await (rt as any).turnHeader("ledger-cap")).toContain(`daily token budget ${(100e6).toLocaleString()}`);
  await setSettings("ledger-cap", { dailyBudgetUsd: 50 });
  expect((await (rt as any).blocked("ledger-cap")).text).toContain("budget $50.00");
  await setSettings("ledger-cap", { dailyBudgetUsd: 0 });
  expect((await (rt as any).blocked("ledger-cap")).text).toContain("budget $0.00");
  await setSettings("ledger-cap", { dailyBudgetUsd: 100, dailyTokenBudget: 1e6 });
  expect((await (rt as any).blocked("ledger-cap")).text).toContain(`budget ${(1e6).toLocaleString()}`);
});

it("CLI tokens=off persists under the 100m default, and a custom cap can be restored", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { here } = await import("./helpers.js");
  const rt = new Runtime(() => {}); await rt.create("cli-cap"); await rt.stopAgent("cli-cap");
  const c = new ControlServer(rt, () => {}, () => {}); await c.start(); c.open();
  const cli = (args: string[]) => promisify(execFile)(join(here, "..", "node_modules", ".bin", "tsx"), [join(here, "..", "src", "cli.ts"), ...args], { timeout: 10000, env: { ...process.env } });
  try {
    expect((await cli(["settings", "cli-cap"])).stdout).toContain(`${(100e6).toLocaleString()} a day`);
    await cli(["set", "cli-cap", "tokens=off"]);
    expect((await effectiveSettings(await loadAgent("cli-cap"))).dailyTokenBudget).toBe(null);
    expect((await cli(["settings", "cli-cap"])).stdout).toContain("no limit");
    await cli(["set", "cli-cap", "tokens=7m"]);
    expect((await effectiveSettings(await loadAgent("cli-cap"))).dailyTokenBudget).toBe(7e6);
  } finally { await c.stop(); }
});

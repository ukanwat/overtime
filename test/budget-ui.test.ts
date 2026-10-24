import { it, expect, afterEach, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fakeHome, until } from "./helpers.js";
import { FakeClient, TestTerminal } from "./tui-fake.js";
fakeHome();
const { runApp } = await import("../src/tui/app.js");
afterEach(() => vi.unstubAllEnvs());
const wait = (t: TestTerminal, text: string) => until(async () => (await t.screen()).includes(text), 3000, text);

it.each([[110, false], [48, true], [32, true]] as const)("renders selected tokens at %s cols, NO_COLOR=%s, without extra rows or overflow", async (cols, noColor) => {
  vi.stubEnv("OVERTIME_STILL", "1"); if (noColor) vi.stubEnv("NO_COLOR", "1");
  const c = new FakeClient(); Object.assign(c.data.agents[0], { costReported: false, spentUsd: 99, tokensToday: 4e6, budgetTokens: 20e6 });
  const t = new TestTerminal(cols, 22);
  const { stop } = await runApp({ terminal: t as any, client: c as any, onQuit: () => {} });
  try {
    await wait(t, "Tokens 4m/20m 20% today");
    const screen = await t.screen();
    expect(screen.split("\n").every((line) => visibleWidth(line) <= cols)).toBe(true);
    const row = screen.split("\n").find((line) => line.includes("Tokens 4m"))!;
    const lines = screen.split("\n"); const header = lines[lines.indexOf(row) - 1];
    expect(header).toContain("repo-keeper");
    if (cols === 110) expect(row).toMatch(/CI green; watching the dependen… \[━━······\] Tokens 4m\/20m 20% today  ·  claude/);
    // Too little room for the activity: none of it, not "…" or "CI g…", and no extra row.
    else expect(row.trimStart()).toMatch(/^(\[━━······\] )?Tokens 4m\/20m 20% today/);
    if (cols === 48) expect(row).toContain("[━━······] Tokens 4m/20m 20% today  ·  claude");
    if (cols === 32) expect(row).not.toContain("[");
    if (noColor) expect(t.raw).not.toMatch(/\x1b\[(?:[0-9;]*;)?(?:38|48);/);
    if (process.env.OVERTIME_CAPTURE_BUDGET === "1") writeFileSync(`../budget-${cols}${noColor ? "-no-color" : ""}.txt`, screen + "\n");
  } finally { stop(); }
});

it("new-agent draft shows the inherited cap and submits an explicit token off choice", async () => {
  vi.stubEnv("OVERTIME_STILL", "1"); const c = new FakeClient(); const t = new TestTerminal(110, 34);
  const { stop } = await runApp({ terminal: t as any, client: c as any, onQuit: () => {} });
  try {
    await wait(t, "Merge the dependency fix?"); t.press("\x0e"); await wait(t, "Name the new agent"); t.type("token-off"); t.press("\r");
    await wait(t, "100m tokens a day");
    for (let n = 0; n < 16 && !(await t.screen()).includes("› Token budget"); n++) { t.press("\x1b[A"); await new Promise((r) => setTimeout(r, 20)); }
    expect(await t.screen()).toContain("› Token budget"); t.press("\r"); t.press("\x01"); t.press("\x0b"); t.type("off"); t.press("\r");
    await wait(t, "none");
    for (let n = 0; n < 16 && !(await t.screen()).includes("› Create token-off"); n++) { t.press("\x1b[B"); await new Promise((r) => setTimeout(r, 20)); }
    t.press("\r"); await wait(t, "Created token-off");
    expect(c.calls.find((call) => call.method === "new")?.params).toMatchObject({ name: "token-off", dailyTokenBudget: null });
  } finally { stop(); }
});

it("existing-agent settings can explicitly turn the token cap off", async () => {
  vi.stubEnv("OVERTIME_STILL", "1"); const c = new FakeClient(); const t = new TestTerminal(110, 34);
  const { stop } = await runApp({ terminal: t as any, client: c as any, onQuit: () => {} });
  try {
    await wait(t, "Merge the dependency fix?"); t.press("\x1b[C"); await wait(t, "Token budget");
    for (let n = 0; n < 16 && !(await t.screen()).includes("› Token budget"); n++) { t.press("\x1b[B"); await new Promise((r) => setTimeout(r, 20)); }
    expect(await t.screen()).toContain("› Token budget"); t.press("\r"); t.press("\x01"); t.press("\x0b"); t.type("off"); t.press("\r");
    await wait(t, "Token budget saved");
    expect(c.calls.filter((call) => call.method === "set").at(-1)?.params).toMatchObject({ name: "repo-keeper", dailyTokenBudget: null });
  } finally { stop(); }
});

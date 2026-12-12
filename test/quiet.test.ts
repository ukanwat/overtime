import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fakeHome, until } from "./helpers.js";

// A backend that stops sending anything without ending its turn (a tool it never marks finished, its
// last words, then silence) must not hang the agent: the turn is ended and retried, and the person's
// messages get through.
fakeHome();
process.env.OVERTIME_QUIET_MS = "3000";
const { Runtime } = await import("../src/daemon/runtime.js");
const { loadAgent } = await import("../src/agent/agent.js");
const { paths } = await import("../src/paths.js");
const { StepBoundary } = await import("../src/runtime/boundary.js");

const logs: string[] = [];
const rt = new Runtime((l) => logs.push(l));
beforeAll(async () => rt.start());
afterAll(async () => rt.stop());

const state = async (name: string) => (await loadAgent(name)).state;

describe("a backend that goes quiet", () => {
  it("has its turn ended after a while with nothing running, and the agent carries on", async () => {
    await rt.create("quiet");
    await rt.send("quiet", "Your job is testing. GO_QUIET");
    await until(async () => (logs.some((l) => /\[quiet\].*went quiet for/.test(l)) ? true : null), 30_000, "the quiet turn ended");
    expect(logs.join("\n")).toMatch(/\[quiet\] fake is having trouble \(1\), retrying/);
    expect((await state("quiet")).failures ?? 0).toBe(0);
    const runs = readdirSync(join(paths.meta("quiet"), "runs")).filter((f) => f.startsWith("main_")).sort();
    expect(readFileSync(join(paths.meta("quiet"), "runs", runs[0]), "utf8")).toContain("went quiet for");
  });
});

describe("a message for a busy agent", () => {
  it("interrupts once the agent talks again, even if the backend never marked its tool finished", () => {
    const b = new StepBoundary();
    let stopped = 0;
    b.update({ sessionUpdate: "tool_call", toolCallId: "t1", status: "in_progress" } as any);
    b.stop(() => stopped++);
    expect(stopped).toBe(0); // a tool is running: wait for it
    b.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done." } } as any);
    expect(stopped).toBe(1);
  });
});

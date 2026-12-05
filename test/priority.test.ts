import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHome, until } from "./helpers.js";

fakeHome();
const { AcpSession } = await import("../src/acp/session.js");
const { AGENT_NICE, agentLaunch } = await import("../src/runtime/priority.js");
const { classify } = await import("../src/runtime/errors.js");

describe("agents' priority", () => {
  it("runs a backend, and everything it starts, below the person's own apps", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "overtime-nice-"));
    const s = await AcpSession.open({ backend: "fake", cwd, mcpServers: [], onPermission: () => ({ outcome: { outcome: "cancelled" } }) as any });
    await s.newSession();
    await s.prompt("REPORT_NICE");
    await until(async () => existsSync(join(cwd, "nice-child.txt")) && readFileSync(join(cwd, "nice-child.txt"), "utf8").trim() !== "", 5_000, "the child reported");
    await s.close();
    expect(Number(readFileSync(join(cwd, "nice.txt"), "utf8"))).toBe(AGENT_NICE);
    expect(Number(readFileSync(join(cwd, "nice-child.txt"), "utf8"))).toBe(AGENT_NICE);
  });

  it("treats a backend too slow to start as passing trouble, not the agent failing", () => {
    expect(classify(Object.assign(new Error("Starting claude timed out after 180s"), { code: "ETIMEDOUT" }))).toBe("transient");
  });

  it("on macOS also starts agents' work in the utility class, which what it starts inherits", () => {
    expect(agentLaunch("claude", ["--acp"], "darwin", () => true)).toEqual({ command: "/usr/sbin/taskpolicy", args: ["-c", "utility", "claude", "--acp"] });
    expect(agentLaunch("claude", ["--acp"], "linux", () => true)).toEqual({ command: "claude", args: ["--acp"] });
    expect(agentLaunch("claude", ["--acp"], "darwin", () => false)).toEqual({ command: "claude", args: ["--acp"] });
  });
});

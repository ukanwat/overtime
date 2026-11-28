import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHome } from "./helpers.js";

fakeHome();
const { BUILTIN_BACKENDS, backendCommand, backendMissing, isolationEnv } = await import("../src/acp/backends.js");
const { BackendError, needsPerson } = await import("../src/runtime/errors.js");

describe("antigravity backend", () => {
  const PATH = process.env.PATH;
  afterEach(() => {
    process.env.PATH = PATH;
  });

  it("is built in, and runs Antigravity's CLI as an ACP server with isolated worker sessions", async () => {
    expect(BUILTIN_BACKENDS).toContain("antigravity");
    expect(await backendCommand("antigravity")).toEqual({ command: "agy", args: ["acp", "--process-per-session"], fallbackArgs: [["acp"]] });
    expect(await isolationEnv("antigravity", "unused")).toEqual({});
  });

  it("is missing when agy isn't on the PATH, and says where to get it", async () => {
    const bin = mkdtempSync(join(tmpdir(), "overtime-agy-"));
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    expect(await backendMissing("antigravity")).toMatch(/^antigravity isn't installed\. Install Antigravity CLI from https:\/\/antigravity\.google/);
    writeFileSync(join(bin, "agy"), "#!/bin/sh\n");
    chmodSync(join(bin, "agy"), 0o755);
    expect(await backendMissing("antigravity")).toBeNull();
  });

  it("tells the person to sign in with agy, and Gemini CLI users to use an API key or switch", () => {
    const signedOut = new BackendError("Authentication required", "antigravity", -32000);
    expect(needsPerson(signedOut, "antigravity", "scout")).toContain("run `agy`, and sign in with Google");
    expect(needsPerson(new BackendError("Authentication required", "gemini", -32000), "gemini", "scout")).toContain("switch the agent to antigravity");
  });
});

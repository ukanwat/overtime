import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHome, until } from "./helpers.js";

const home = fakeHome();
const notes = process.env.OVERTIME_FAKE_NOTES!;
const { BUILTIN_BACKENDS, backendCommand, backendMissing, piHome, piHomeDone } = await import("../src/acp/backends.js");
const { toAcpMcp } = await import("../src/acp/session.js");
const { needsPerson } = await import("../src/runtime/errors.js");

const scratch = () => mkdtempSync(join(tmpdir(), "overtime-pi-"));

describe("pi backend", () => {
  const saved = { PATH: process.env.PATH, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  afterEach(() => {
    process.env.PATH = saved.PATH;
    if (saved.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved.PI_CODING_AGENT_DIR;
  });

  /** A PATH with a `pi` that says it's this version (and npx, which pi-acp runs through). */
  function piOnPath(version: string | null): void {
    const bin = scratch();
    if (version) {
      writeFileSync(join(bin, "pi"), `#!/bin/sh\necho ${version}\n`);
      chmodSync(join(bin, "pi"), 0o755);
    }
    writeFileSync(join(bin, "npx"), "#!/bin/sh\n");
    chmodSync(join(bin, "npx"), 0o755);
    process.env.PATH = `${bin}:/usr/bin:/bin`;
  }

  it("is built in, and runs through the pi-acp adapter", async () => {
    expect(BUILTIN_BACKENDS).toContain("pi");
    expect(await backendCommand("pi")).toEqual({ command: "npx", args: ["-y", "pi-acp"] });
  });

  it("is missing when pi isn't installed or is older than its own MCP support", async () => {
    piOnPath(null);
    expect(await backendMissing("pi")).toMatch(/^pi isn't installed\. Install pi: npm install -g @earendil-works\/pi-coding-agent/);
    piOnPath("0.80.6");
    expect(await backendMissing("pi")).toBe("pi 0.80.6 is too old: Overtime needs 0.99.2 or later. Update it with npm install -g @earendil-works/pi-coding-agent.");
    piOnPath("0.99.1");
    expect(await backendMissing("pi")).toMatch(/too old/);
    for (const v of ["0.99.2", "1.3.0", "v2.0.0"]) {
      piOnPath(v);
      expect(await backendMissing("pi")).toBeNull();
    }
  });

  it("says how to sign in when pi has no provider", () => {
    const authRequired = Object.assign(new Error("Authentication required"), { code: -32000 });
    expect(needsPerson(authRequired, "pi", "ann")).toContain("run `pi`, and sign in with /login");
  });

  describe("its own folder for each session", () => {
    let theirs: string;
    let meta: string;
    beforeEach(() => {
      theirs = scratch();
      meta = scratch();
      process.env.PI_CODING_AGENT_DIR = theirs;
    });

    it("gets the session's MCP servers, Overtime's tools among them, declared to the model directly", async () => {
      const servers = toAcpMcp([
        { name: "overtime", url: "http://127.0.0.1:4000/mcp/abc" },
        { name: "github", command: "gh-mcp", args: ["--x"], env: { A: "1" } },
      ]);
      const env = await piHome(meta, servers);
      expect(env.PI_CODING_AGENT_DIR.startsWith(join(meta, "pi", "session-"))).toBe(true);
      expect(env.PI_CODING_AGENT_SESSION_DIR).toBe(join(meta, "pi", "sessions"));
      expect(JSON.parse(readFileSync(join(env.PI_CODING_AGENT_DIR, "mcp.json"), "utf8"))).toEqual({
        mcpServers: {
          overtime: { url: "http://127.0.0.1:4000/mcp/abc", headers: {}, exposure: "direct" },
          github: { command: "gh-mcp", args: ["--x"], env: { A: "1" }, exposure: "direct" },
        },
      });
      // Each session its own: two at once never share one address for Overtime's tools.
      const other = await piHome(meta, servers);
      expect(other.PI_CODING_AGENT_DIR).not.toBe(env.PI_CODING_AGENT_DIR);
    });

    it("shares the person's sign-in and models by link, and only their default model of their settings", async () => {
      writeFileSync(join(theirs, "auth.json"), "{}");
      writeFileSync(join(theirs, "models.json"), JSON.stringify({ providers: { mine: { baseUrl: "http://localhost:1/v1", api: "openai-completions", models: [{ id: "m" }] } } }));
      writeFileSync(join(theirs, "settings.json"), JSON.stringify({ defaultProvider: "mine", defaultModel: "m", defaultThinkingLevel: "high", extensions: ["~/ext.ts"], packages: ["npm:x"] }));
      mkdirSync(join(theirs, "extensions"));
      const { PI_CODING_AGENT_DIR: dir } = await piHome(meta, []);
      for (const f of ["auth.json", "models.json"]) {
        expect(lstatSync(join(dir, f)).isSymbolicLink()).toBe(true);
        expect(readlinkSync(join(dir, f))).toBe(join(theirs, f));
      }
      expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual({ defaultProvider: "mine", defaultModel: "m", defaultThinkingLevel: "high", quietStartup: true, defaultProjectTrust: "never" });
      expect(existsSync(join(dir, "extensions"))).toBe(false);
      await piHomeDone(dir);
      expect(existsSync(dir)).toBe(false);
      expect(readFileSync(join(theirs, "auth.json"), "utf8")).toBe("{}");
    });

    it("leaves nothing in the person's pi folder when they have no sign-in there", async () => {
      const { PI_CODING_AGENT_DIR: dir } = await piHome(meta, []);
      writeFileSync(join(dir, "auth.json"), "{}"); // pi made one of its own
      await piHomeDone(dir);
      expect(existsSync(join(theirs, "auth.json"))).toBe(false);
      expect(existsSync(dir)).toBe(false);
    });
  });
});

describe("a pi agent's turn", () => {
  const settingsFile = join(home, "settings.json");
  const before = readFileSync(settingsFile, "utf8");
  let rt: any;
  let paths: any;
  let loadAgent: any;

  beforeAll(async () => {
    // The scripted backend under pi's name, behind a script that keeps what pi would have been given.
    const fake = JSON.parse(before).customBackends.fake;
    const script = join(scratch(), "pi-acp");
    writeFileSync(script, `#!/bin/sh\ncp "$PI_CODING_AGENT_DIR/mcp.json" "${notes}/pi-mcp.json"\necho "$PI_CODING_AGENT_DIR $PI_CODING_AGENT_SESSION_DIR" > "${notes}/pi-env"\nexec "${fake.command}" ${fake.args.map((a: string) => `"${a}"`).join(" ")}\n`);
    chmodSync(script, 0o755);
    writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(before), customBackends: { ...JSON.parse(before).customBackends, pi: { command: script } } }));
    process.env.PI_CODING_AGENT_DIR = scratch();
    const { Runtime } = await import("../src/daemon/runtime.js");
    ({ paths } = await import("../src/paths.js"));
    ({ loadAgent } = await import("../src/agent/agent.js"));
    rt = new Runtime(() => {});
    await rt.start();
  });
  afterAll(async () => {
    await rt?.stop();
    writeFileSync(settingsFile, before);
  });

  it("gives pi Overtime's tools through its own MCP settings, and clears its session folder after", async () => {
    await rt.create("pia", { backend: "pi" });
    await rt.send("pia", "Your job is testing.");
    await until(async () => existsSync(join(notes, "pi-env")) && (await loadAgent("pia")).state.status === "asleep" && !rt.mainRunning.has("pia"), 30_000, "pia's turn");
    const mcp = JSON.parse(readFileSync(join(notes, "pi-mcp.json"), "utf8")).mcpServers;
    expect(mcp.overtime).toMatchObject({ url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]{32}$/), exposure: "direct" });
    const [dir, sessions] = readFileSync(join(notes, "pi-env"), "utf8").trim().split(" ");
    expect(dir.startsWith(join(paths.meta("pia"), "pi", "session-"))).toBe(true);
    expect(sessions).toBe(join(paths.meta("pia"), "pi", "sessions"));
    await until(async () => !existsSync(dir), 10_000, "the session folder removed");
    expect(readdirSync(join(paths.meta("pia"), "pi")).filter((f) => f.startsWith("session-"))).toEqual([]);
  });
});

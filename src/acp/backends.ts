import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk";
import { loadSettings } from "../settings.js";

export interface BackendCommand {
  command: string;
  args: string[];
  /** Other arguments to try, in order, if the backend exits straight away with these (an older version). */
  fallbackArgs?: string[][];
}

const require = createRequire(import.meta.url);

/** Built-in backends: any other ACP agent can be added under customBackends in settings.json. */
export const BUILTIN_BACKENDS = ["claude", "codex", "antigravity", "gemini", "opencode", "pi"];

/** What to install when a built-in backend's command isn't there. */
const INSTALL: Record<string, string> = {
  codex: "npx (comes with Node.js), and sign in to Codex once with `npx @openai/codex login`",
  antigravity: "Antigravity CLI from https://antigravity.google, then run `agy` once to sign in",
  gemini: "Gemini CLI: npm install -g @google/gemini-cli, then run `gemini` once to sign in (it takes a Gemini API key; personal Google accounts now use antigravity)",
  opencode: "OpenCode: brew install sst/tap/opencode (or npm install -g opencode-ai), then `opencode auth login`",
  pi: "pi: npm install -g @earendil-works/pi-coding-agent, then run `pi` once and sign in with /login",
};

/** The oldest pi with MCP servers of its own (0.99.2), which is how an agent's tools reach it. */
const PI_MIN = [0, 99, 2];

/** Whether a command can be run: an existing file for a path, or found on PATH for a bare name. */
export function commandExists(cmd: string): boolean {
  if (cmd.includes("/")) return existsSync(cmd);
  return onPath(cmd);
}

function onPath(cmd: string): boolean {
  try {
    execFileSync("sh", ["-c", `command -v "${cmd.replace(/"/g, "")}"`], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}


/** How to start each backend as an ACP agent on stdio. */
export async function backendCommand(name: string): Promise<BackendCommand> {
  const custom = (await loadSettings()).customBackends[name];
  if (custom) return { command: custom.command, args: custom.args ?? [] };
  switch (name) {
    case "claude": {
      // Bundled dependency, so Claude works with no extra install (it uses your Claude Code login).
      const entry = require.resolve("@agentclientprotocol/claude-agent-acp/dist/index.js");
      return { command: process.execPath, args: [entry] };
    }
    case "codex":
      return { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp"] };
    case "antigravity":
      // Google's successor to Gemini CLI, and the one that takes a personal Google account.
      // --process-per-session isolates each session in its own worker and enables HTTP MCP.
      return { command: "agy", args: ["acp", "--process-per-session"], fallbackArgs: [["acp"]] };
    case "gemini":
      // Gemini CLI renamed --experimental-acp to --acp; an older version exits on the new flag, and
      // then the old one is tried (see AcpSession.open).
      return { command: "gemini", args: ["--acp"], fallbackArgs: [["--experimental-acp"]] };
    case "opencode":
      return { command: "opencode", args: ["acp"] };
    case "pi":
      // An ACP adapter that runs the pi on your PATH (see piHome for how the agent's tools reach it).
      return { command: "npx", args: ["-y", "pi-acp"] };
    default:
      throw new Error(`Unknown backend "${name}". Use ${BUILTIN_BACKENDS.join(", ")}, or add it under customBackends in settings.json.`);
  }
}

/** Why a backend can't start on this machine (its command isn't installed), or null if it can. */
export async function backendMissing(name: string): Promise<string | null> {
  const custom = (await loadSettings()).customBackends[name];
  if (custom) return custom.command.includes("/") || onPath(custom.command) ? null : `"${custom.command}" isn't installed or isn't on your PATH.`;
  if (name === "claude") return null;
  if (!BUILTIN_BACKENDS.includes(name)) return `Unknown backend "${name}".`;
  if (name === "pi") return piMissing();
  return onPath(name === "codex" ? "npx" : name === "antigravity" ? "agy" : name) ? null : `${name} isn't installed. Install ${INSTALL[name]}.`;
}

/** Why pi can't run here: not installed, or a version older than PI_MIN. */
function piMissing(): string | null {
  if (!onPath("npx") || !onPath("pi")) return `pi isn't installed. Install ${INSTALL.pi}.`;
  let version = "";
  try {
    version = execFileSync("pi", ["--version"], { encoding: "utf8", timeout: 10_000 }).trim();
  } catch {}
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  if (!v) return null; // can't tell: let it start, and a failure says why
  const older = v.findIndex((n, i) => n !== PI_MIN[i]);
  if (older >= 0 && v[older] < PI_MIN[older]) return `pi ${v.join(".")} is too old: Overtime needs ${PI_MIN.join(".")} or later. Update it with npm install -g @earendil-works/pi-coding-agent.`;
  return null;
}

/**
 * Keeping an agent apart from the person's own setup of a backend: their personal MCP servers,
 * instructions, skills and settings. Claude gets this through its session options (see AcpSession).
 * Codex reads everything from its home folder, so each agent gets its own (CODEX_HOME), sharing only
 * the person's sign-in. Pi too, a folder for each session (see piHome). Antigravity, Gemini and OpenCode
 * have no such switch: they also read the person's own setup.
 *
 * And no memory system of the backend's own: an agent keeps what it learns in its folder (memory/),
 * the same on every backend. Claude's auto-memory is off here and in its session options; Codex's
 * memories feature is off in the agent's own config (see codexMemoriesOff); Gemini's in a project
 * settings file in the agent's folder (see geminiMemoryOff). Antigravity's CLI and OpenCode have no memory
 * of their own: only plugins in the person's own config add one.
 */
export async function isolationEnv(backend: string, agentMeta: string): Promise<Record<string, string>> {
  if (backend === "claude") return {
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    // Native compaction keeps the session (and its summary) instead of resetting the agent.
    // Let it use a 1M model's whole window; Claude caps this to smaller models and reserves
    // room for its summary. Respect an explicit compaction policy in the inherited
    // environment, including percentage-only policies.
    ...(!process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW && !process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
      ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000" }
      : {}),
  };
  if (backend !== "codex") return {};
  const own = join(agentMeta, "codex-home");
  await mkdir(own, { recursive: true });
  const theirs = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
  const link = join(own, "auth.json");
  await shareSignIn(theirs, link);
  await codexMemoriesOff(join(own, "config.toml"));
  return { CODEX_HOME: own };
}

/**
 * Pi's own folder for one session (PI_CODING_AGENT_DIR). pi-acp doesn't pass the session's MCP servers on to
 * pi, so they go in this folder's mcp.json, their tools declared to the model like pi's own ("direct").
 * One folder per session, since each session has its own address for Overtime's tools; removed by
 * piHomeDone. Nothing of the person's own pi comes in (extensions, skills, prompts, MCP servers, and no
 * project settings from the folder it works in) except their sign-in (auth.json), their own models
 * (models.json) and their default model. Its sessions are kept for the agent (pi/sessions), so a session
 * can be continued. Pi has no memory of its own: only extensions add one.
 */
export async function piHome(agentMeta: string, servers: McpServer[]): Promise<Record<string, string>> {
  const dir = join(agentMeta, "pi", `session-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  const theirs = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  await shareSignIn(join(theirs, "auth.json"), join(dir, "auth.json"));
  if (existsSync(join(theirs, "models.json"))) await symlink(join(theirs, "models.json"), join(dir, "models.json")).catch(() => {});
  let own: any = {};
  try {
    own = JSON.parse(await readFile(join(theirs, "settings.json"), "utf8"));
  } catch {}
  const settings = {
    defaultProvider: own?.defaultProvider,
    defaultModel: own?.defaultModel,
    defaultThinkingLevel: own?.defaultThinkingLevel,
    // No startup notes mixed into the reply, and no waiting on a trust question nobody can answer.
    quietStartup: true,
    defaultProjectTrust: "never",
  };
  await writeFile(join(dir, "settings.json"), JSON.stringify(settings, null, 2) + "\n");
  const mcpServers: Record<string, unknown> = {};
  for (const s of servers) {
    if ("type" in s && s.type === "http") mcpServers[s.name] = { url: s.url, headers: Object.fromEntries(s.headers.map((h) => [h.name, h.value])), exposure: "direct" };
    else if (!("type" in s)) mcpServers[s.name] = { command: s.command, args: s.args, env: Object.fromEntries(s.env.map((e) => [e.name, e.value])), exposure: "direct" };
  }
  await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers }, null, 2) + "\n");
  return { PI_CODING_AGENT_DIR: dir, PI_CODING_AGENT_SESSION_DIR: join(agentMeta, "pi", "sessions") };
}

/** A pi session's folder is done with: a sign-in pi refreshed goes back to the person's own, and the folder goes. */
export async function piHomeDone(dir: string): Promise<void> {
  const theirs = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "auth.json");
  // No sign-in of theirs: nothing to give back (and no file of ours left in their pi folder).
  if (existsSync(theirs)) await shareSignIn(theirs, join(dir, "auth.json")).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

/**
 * Gemini CLI's memory off for sessions in this folder, through its project settings
 * (<cwd>/.gemini/settings.json): its save_memory tool excluded (older versions have one) and Auto Memory
 * off. Anything else in the file is kept. Gemini reads project settings only in a folder it trusts.
 */
export async function geminiMemoryOff(cwd: string): Promise<void> {
  const file = join(cwd, ".gemini", "settings.json");
  let cur: any = {};
  try {
    cur = JSON.parse(await readFile(file, "utf8"));
  } catch (e: any) {
    if (e?.code !== "ENOENT") return; // a file that isn't JSON is the person's to fix, not ours to replace
  }
  if (!cur || typeof cur !== "object") return;
  const exclude: string[] = Array.isArray(cur.tools?.exclude) ? cur.tools.exclude : [];
  if (exclude.includes("save_memory") && cur.experimental?.autoMemory === false) return;
  const next = { ...cur, tools: { ...(cur.tools ?? {}), exclude: [...new Set([...exclude, "save_memory"])] }, experimental: { ...(cur.experimental ?? {}), autoMemory: false } };
  await mkdir(join(cwd, ".gemini"), { recursive: true });
  await writeFile(file, JSON.stringify(next, null, 2) + "\n");
}

/**
 * Codex's memories off in the agent's own config.toml: the feature itself, and its [memories] settings
 * (neither generating new memories nor using old ones). It's off by default today; this keeps it off if
 * that changes. What the file already says about memories is left as it is.
 */
export async function codexMemoriesOff(file: string): Promise<void> {
  let cur = await readFile(file, "utf8").catch(() => "");
  const before = cur;
  const end = () => (cur && !cur.endsWith("\n") ? "\n" : "") + (cur ? "\n" : "");
  if (!/^\s*\[memories\]/m.test(cur)) cur += `${end()}[memories]\ngenerate_memories = false\nuse_memories = false\n`;
  const features = /^\s*\[features\]\s*$/m.exec(cur);
  const featureSet = features && /^\s*memories\s*=/m.test(cur.slice(features.index).split(/^\s*\[(?!features\])/m)[0]);
  if (!featureSet) {
    cur = features ? `${cur.slice(0, features.index + features[0].length)}\nmemories = false${cur.slice(features.index + features[0].length)}` : `${cur}${end()}[features]\nmemories = false\n`;
  }
  if (cur !== before) await writeFile(file, cur);
}

/**
 * The agent's Codex uses the person's sign-in through a link to their auth.json. If Codex replaced the
 * link with a file of its own (it refreshed the sign-in), the newer of the two is the valid one: it's
 * copied to the person's, and the link put back.
 */
export async function shareSignIn(theirs: string, link: string): Promise<void> {
  const st = await lstat(link).catch(() => null);
  if (st?.isSymbolicLink()) return;
  if (st?.isFile()) {
    const mine = st.mtimeMs;
    const other = (await stat(theirs).catch(() => null))?.mtimeMs ?? 0;
    if (mine > other) await copyFile(link, theirs);
    await rm(link, { force: true });
  }
  if (existsSync(theirs)) await symlink(theirs, link).catch(() => {});
}

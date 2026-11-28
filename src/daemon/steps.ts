/** What Overtime's own tools look like to the person: what the agent is doing, not the tool's name. */
const OVERTIME_TOOLS: Record<string, string> = {
  send: "Writing to you",
  ask: "Asking you something",
  wake: "Planning when to work next",
  cancel: "Stopping a watch or helper",
  spawn: "Starting a helper",
  tell: "Writing to a helper",
  message: "Messaging another agent",
  helpers: "Checking on its helpers",
  update: "Reporting progress",
  done: "Handing back its result",
  skill: "Reading a skill",
};

/** The step for one of Overtime's own tools, reported by Overtime itself when the tool runs. */
export function ownToolStep(tool: string): string {
  return OVERTIME_TOOLS[tool] ?? "Working";
}

/**
 * Which MCP server a tool call goes to, from what the backend says about it: Claude's
 * `_meta.claudeCode.mcpServer`, Codex's `rawInput.server` on an MCP call; otherwise the tool's name,
 * split into its parts (or Antigravity's `mcp_<server>_<tool>` prefix) and matched against the
 * servers this agent actually has (every backend puts the server's name in the tool's name, each
 * with its own separator).
 */
function mcpServerOf(u: any, servers: readonly string[]): string | null {
  const meta = u?._meta ?? {};
  const named = meta.claudeCode?.mcpServer?.name;
  if (typeof named === "string") return named;
  if (meta.is_mcp_tool_call === true && typeof u?.rawInput?.server === "string") return u.rawInput.server;
  const name = [meta.claudeCode?.toolName, u?.name, u?.title].find((x) => typeof x === "string" && x) as string | undefined;
  if (!name) return null;
  const parts = new Set(name.split(/__|[.:/]/));
  const hit = servers.find((s) => parts.has(s));
  if (hit) return hit;
  // Antigravity prefixes MCP tool names with a single underscore: `mcp_<server>_<tool>`.
  // Match longest server name first so `linear_v2` wins over `linear`.
  if (name.startsWith("mcp_")) {
    const byLen = [...servers].sort((a, b) => b.length - a.length);
    for (const s of byLen) {
      if (name.startsWith(`mcp_${s}_`)) return s;
      const norm = s.replace(/[^a-zA-Z0-9_]/g, "_");
      if (norm !== s && name.startsWith(`mcp_${norm}_`)) return s;
    }
  }
  return null;
}

/**
 * A tool call as a few calm words for the person: what kind of thing the agent is doing ("Running a
 * command", "Editing files"), from the call's ACP kind, never a tool's internal name or the gory details.
 * Null when the call says nothing worth showing, and for Overtime's own tools, whose step Overtime
 * reports itself when they run (see ownToolStep).
 */
export function describeStep(u: any, servers: readonly string[] = []): string | null {
  const server = mcpServerOf(u, ["overtime", ...servers]);
  if (server === "overtime") return null;
  if (server) return `Using ${server}`;
  switch (typeof u?.kind === "string" ? u.kind : "") {
    case "execute":
      return "Running a command";
    case "read":
      return "Reading files";
    case "edit":
      return "Editing files";
    case "delete":
    case "move":
      return "Tidying files";
    case "search":
      return "Searching";
    case "fetch":
      return "Looking things up";
    case "think":
      return "Thinking";
    default:
      return null;
  }
}

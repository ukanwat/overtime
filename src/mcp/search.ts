/**
 * On-demand tool search for external MCP servers on backends without Claude's built-in ToolSearch.
 * Instead of dumping hundreds of external tool schemas eagerly (which wastes context and, on backends
 * with a tool-declaration cap such as Antigravity, silently drops Overtime's own tools), servers with
 * more than a handful of tools expose two tiny tools: `search_tools` and `call_tool`.
 */

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Servers with at most this many tools AND at most this many serialized schema bytes stay direct. */
export const SEARCH_TOOL_COUNT = 5;
export const SEARCH_SCHEMA_BYTES = 4_000;

export function shouldSearch(tools: readonly ToolInfo[]): boolean {
  return tools.length > SEARCH_TOOL_COUNT || JSON.stringify(tools).length > SEARCH_SCHEMA_BYTES;
}

/** The two proxy tools exposed for a large external MCP server. */
export function searchToolDefs(serverName: string, count: number): ToolInfo[] {
  return [
    {
      name: "search_tools",
      description: `Search the ${count} tools on ${serverName} and get their exact names and input schemas before calling them with call_tool. Give keywords (e.g. "create issue"), a tool name, or "*" to list all tool names.`,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: 'Keywords to match tool names/descriptions, a tool name, or "*" to list all tool names.' },
          limit: { type: "integer", minimum: 1, maximum: 25, description: "Maximum matching tools to return with full input schemas (default 10)." },
        },
        required: ["query"],
      },
    },
    {
      name: "call_tool",
      description: `Call any of the ${count} tools on ${serverName} by its exact name (find names and schemas with search_tools first).`,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: `Exact tool name on ${serverName}.` },
          arguments: { type: "object", description: "Arguments object matching the tool's inputSchema." },
        },
        required: ["name"],
      },
    },
  ];
}

const tokens = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function schemaKeys(schema: Record<string, unknown> | undefined): string {
  const props = schema && typeof schema.properties === "object" && schema.properties ? Object.keys(schema.properties) : [];
  return props.join(" ").toLowerCase();
}

/** Rank tools matching a query by exact name, name tokens, description and parameter names. */
export function matchTools(tools: readonly ToolInfo[], query: string, limit = 10): ToolInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const qTokens = tokens(q);
  const scored: { tool: ToolInfo; score: number }[] = [];
  for (const tool of tools) {
    const name = tool.name.toLowerCase();
    const nameTokens = new Set(tokens(name));
    const desc = (tool.description ?? "").toLowerCase();
    const keys = schemaKeys(tool.inputSchema);
    let score = 0;
    if (name === q) score += 100;
    else if (name.includes(q)) score += 50;
    for (const tok of qTokens) {
      if (nameTokens.has(tok)) score += 20;
      else if (name.includes(tok)) score += 12;
      if (desc.includes(tok)) score += 6;
      if (keys.includes(tok)) score += 4;
    }
    if (score > 0) scored.push({ tool, score });
  }
  scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return scored.slice(0, Math.max(1, Math.min(25, limit))).map((x) => x.tool);
}

function oneLine(desc?: string): string {
  if (!desc) return "";
  const clean = desc.replace(/\s+/g, " ").trim();
  const cut = clean.indexOf(". ");
  const first = cut > 0 && cut < 110 ? clean.slice(0, cut + 1) : clean;
  return first.length > 110 ? `${first.slice(0, 109)}…` : first;
}

/** Plain-text response for `search_tools`: either a compact directory ("*") or full schemas for top matches. */
export function formatSearchResults(serverName: string, tools: readonly ToolInfo[], query: string, limit = 10): string {
  const q = query.trim();
  if (!q || q === "*") {
    const lines = tools.map((t) => {
      const summary = oneLine(t.description);
      return summary ? `- ${t.name}: ${summary}` : `- ${t.name}`;
    });
    return `${serverName} has ${tools.length} tools. Call search_tools with a tool name or keywords to get its full input schema, then call_tool to run it:\n${lines.join("\n")}`;
  }
  const hits = matchTools(tools, q, limit);
  if (!hits.length) {
    const sample = tools.slice(0, 30).map((t) => t.name).join(", ");
    const more = tools.length > 30 ? `, … (${tools.length - 30} more)` : "";
    return `No tools on ${serverName} matched "${q}". Try broader keywords or query: "*" to list all ${tools.length} tools.\nAvailable: ${sample}${more}`;
  }
  const blocks = hits.map((t) => {
    const schema = JSON.stringify(t.inputSchema ?? { type: "object", properties: {} });
    return `### ${t.name}${t.description ? `\n${t.description.trim()}` : ""}\nSchema: ${schema}`;
  });
  return `Matched ${hits.length} of ${tools.length} tools on ${serverName}. Call any with call_tool({ name, arguments }):\n\n${blocks.join("\n\n")}`;
}

/** Helpful error when `call_tool` gets an unknown tool name, suggesting close matches. */
export function missingToolMessage(serverName: string, tools: readonly ToolInfo[], wanted: string): string {
  const close = matchTools(tools, wanted, 5).map((t) => t.name);
  const hint = close.length ? ` Closest matches: ${close.join(", ")}.` : "";
  return `No tool called "${wanted}" on ${serverName}.${hint} Use search_tools to find exact tool names and input schemas.`;
}

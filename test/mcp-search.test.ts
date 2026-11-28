import { describe, it, expect, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { fakeHome } from "./helpers.js";
import { formatSearchResults, matchTools, missingToolMessage, shouldSearch } from "../src/mcp/search.js";

fakeHome();
const { toAcpMcp } = await import("../src/acp/session.js");

const closers: (() => void)[] = [];
afterAll(() => closers.forEach((c) => c()));

async function startHttpMcp(name: string, tools: { name: string; description: string }[]): Promise<{ url: string; close: () => void }> {
  const srv: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const mcp = new McpServer({ name, version: "1.0.0" });
    for (const t of tools) {
      mcp.registerTool(
        t.name,
        { description: t.description, inputSchema: { title: z.string().optional(), id: z.string().optional() } },
        async (args) => ({ content: [{ type: "text", text: `ran:${t.name}:${JSON.stringify(args)}` }] }),
      );
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/mcp`;
  const close = () => srv.close();
  closers.push(close);
  return { url, close };
}

async function connectBridged(cfg: { name: string; url?: string; command?: string; args?: string[] }, searchExternal: boolean): Promise<Client> {
  const [s] = toAcpMcp([cfg], true, searchExternal) as any[];
  const client = new Client({ name: "test-cli", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: s.command,
      args: s.args,
      env: { ...(process.env as Record<string, string>), ...Object.fromEntries((s.env ?? []).map((e: any) => [e.name, e.value])) },
      stderr: "pipe",
    }),
  );
  return client;
}

describe("MCP tool search (pure helpers)", () => {
  const tools = [
    { name: "create_issue", description: "Create a new Linear issue in a team", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
    { name: "list_issues", description: "List issues matching filters", inputSchema: { type: "object", properties: { team: { type: "string" } } } },
    { name: "get_flag", description: "Fetch a LaunchDarkly feature flag", inputSchema: { type: "object", properties: { key: { type: "string" } } } },
  ];

  it("switches to search when a server has more than 5 tools or large schemas", () => {
    expect(shouldSearch(tools)).toBe(false);
    expect(shouldSearch(Array.from({ length: 6 }, (_, i) => ({ name: `t${i}`, description: "short" })))).toBe(true);
    expect(shouldSearch([{ name: "huge", description: "x".repeat(4500) }])).toBe(true);
  });

  it("ranks exact and token matches cleanly and formats full schemas or '*' directory", () => {
    expect(matchTools(tools, "create issue").map((t) => t.name)[0]).toBe("create_issue");
    expect(matchTools(tools, "feature flag").map((t) => t.name)).toEqual(["get_flag"]);
    const dir = formatSearchResults("linear", tools, "*");
    expect(dir).toContain("- create_issue:");
    expect(dir).toContain("- list_issues:");
    const res = formatSearchResults("linear", tools, "create issue");
    expect(res).toContain("### create_issue");
    expect(res).toContain('"required":["title"]');
    expect(missingToolMessage("linear", tools, "create_isue")).toContain("create_issue");
  });
});

describe("toAcpMcp search wiring", () => {
  it("never puts Overtime's own tools behind search, while putting external URL and stdio servers in --search mode", () => {
    const out = toAcpMcp(
      [
        { name: "overtime", url: "http://127.0.0.1:9999/mcp/tok" },
        { name: "linear", url: "https://mcp.linear.app/mcp" },
        { name: "github", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
      ],
      true,
      true,
    ) as any[];
    expect(out[0]).toMatchObject({ type: "http", name: "overtime" });
    expect(out[1].args).toContain("--search");
    expect(out[2].args).toContain("--stdio");
    expect(out[2].args).toContain("--search");
    expect(out[2].env.some((e: any) => e.name === "OVERTIME_MCP_STDIO")).toBe(true);
    // Even without HTTP MCP support, overtime still stays direct (no --search).
    const noHttp = toAcpMcp([{ name: "overtime", url: "http://127.0.0.1:9999/mcp/tok" }], false, true) as any[];
    expect(noHttp[0].args).not.toContain("--search");
  });
});

describe("MCP bridge in --search mode (end to end)", () => {
  it("exposes search_tools and call_tool for a large server, searches schemas, and forwards calls", async () => {
    const big = await startHttpMcp(
      "linear",
      Array.from({ length: 20 }, (_, i) => ({
        name: i === 7 ? "create_issue" : `tool_${i}`,
        description: i === 7 ? "Create a new Linear issue with a title" : `Generic helper tool number ${i}`,
      })),
    );
    const c = await connectBridged({ name: "linear", url: big.url }, true);
    try {
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name)).toEqual(["search_tools", "call_tool"]);

      const listed = (await c.callTool({ name: "search_tools", arguments: { query: "*" } })) as any;
      expect(listed.content[0].text).toContain("linear has 20 tools");
      expect(listed.content[0].text).toContain("- create_issue:");

      const found = (await c.callTool({ name: "search_tools", arguments: { query: "create issue" } })) as any;
      expect(found.content[0].text).toContain("### create_issue");
      expect(found.content[0].text).toContain('"title"');

      const ran = (await c.callTool({ name: "call_tool", arguments: { name: "create_issue", arguments: { title: "Fix parity" } } })) as any;
      expect(ran.content[0].text).toBe('ran:create_issue:{"title":"Fix parity"}');

      const bad = (await c.callTool({ name: "call_tool", arguments: { name: "create_isue", arguments: {} } })) as any;
      expect(bad.isError).toBe(true);
      expect(bad.content[0].text).toContain("create_issue");
    } finally {
      await c.close();
    }
  });

  it("keeps a small server (<= 5 tools) direct even when --search is enabled", async () => {
    const small = await startHttpMcp("tiny", [
      { name: "ping", description: "Ping the server" },
      { name: "echo", description: "Echo input" },
    ]);
    const c = await connectBridged({ name: "tiny", url: small.url }, true);
    try {
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(["echo", "ping"]);
      const ran = (await c.callTool({ name: "ping", arguments: { id: "1" } })) as any;
      expect(ran.content[0].text).toBe('ran:ping:{"id":"1"}');
    } finally {
      await c.close();
    }
  });
});

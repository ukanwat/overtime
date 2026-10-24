import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { isolationEnv } from "../src/acp/backends.js";
import { AcpSession, type SessionUpdate } from "../src/acp/session.js";
import { isCompaction } from "../src/runtime/turn.js";

afterEach(() => vi.unstubAllEnvs());

describe("Claude compaction policy", () => {
  it("bounds the native window without changing the parent's environment", async () => {
    vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "");
    vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "");
    expect(await isolationEnv("claude", "unused")).toEqual({
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
    });
    expect(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("");
    expect(await isolationEnv("gemini", "unused")).toEqual({});
  });

  it.each([
    ["300000", ""], ["", "40"], ["150000", "50"],
  ])("leaves an inherited window=%s / percentage=%s policy intact", async (window, percentage) => {
    vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", window);
    vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", percentage);
    // The backend process inherits these; isolationEnv must not replace either one.
    const env = { ...process.env, ...await isolationEnv("claude", "unused") };
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(window);
    expect(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe(percentage);
  });
});

// Actual ACP adapter + bundled Claude binary, with a local deterministic API, never a paid model.
// Opt in because this needs subprocesses and a listening socket (unavailable in some sandboxes).
// The fake API's token counts drive the native threshold; this tests lifecycle, not summary quality.
// Run: OVERTIME_TEST_CLAUDE_NATIVE=1 npx vitest run test/claude-compaction.test.ts
it.skipIf(process.env.OVERTIME_TEST_CLAUDE_NATIVE !== "1")("native compaction survives ACP close/load in the same session", async () => {
  const root = await mkdtemp(join(tmpdir(), "overtime-native-compact-"));
  const requests: { summary: boolean; filler: boolean; chars: number; token: boolean }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.setHeader("content-type", "application/json");
    if (req.url?.includes("count_tokens")) { res.end('{"input_tokens":1000}'); return; }
    if (!req.url?.startsWith("/v1/messages")) { res.end("{}"); return; }
    const body = JSON.parse(raw);
    const summary = raw.includes("Your task is to create a detailed summary") || raw.includes("summarize the conversation");
    const filler = raw.includes("THROWAWAY-FILLER alpha beta");
    requests.push({ summary, filler, chars: raw.length, token: raw.includes("QUARTZ-471") });
    const text = summary ? "Current task: retain QUARTZ-471 and continue. The repeated filler is irrelevant." : "QUARTZ-471";
    const usage = { input_tokens: filler && !summary ? 190000 : 1000, output_tokens: 30,
      cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const message = { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model,
      content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage };
    if (!body.stream) { res.end(JSON.stringify(message)); return; }
    res.setHeader("content-type", "text/event-stream");
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("message_start", { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } });
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 30 } });
    event("message_stop", {}); res.end();
  });
  let session: AcpSession | undefined;
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    vi.stubEnv("OVERTIME_HOME", root);
    vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "");
    vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "");
    // No auth, config, or transcript from the person's actual Claude setup is used.
    const env = { ...await isolationEnv("claude", root), CLAUDE_CONFIG_DIR: root,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as any).port}`,
      ANTHROPIC_API_KEY: "local-test-placeholder", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
      CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_FOUNDRY: "0",
      DISABLE_COMPACT: "0", DISABLE_AUTO_COMPACT: "0",
      CLAUDECODE: "", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", API_TIMEOUT_MS: "10000" };
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", undefined);
    const updates: SessionUpdate[] = [];
    const open = () => AcpSession.open({ backend: "claude", cwd: root, mcpServers: [], env, onUpdate: (u) => updates.push(u),
      onPermission: () => ({ outcome: { outcome: "cancelled" } }) });
    session = await open();
    const id = await session.newSession();
    expect(await session.setModel("claude-opus-5-5")).toBe(true);
    await session.prompt("Remember the current task token QUARTZ-471. Reply OK.");
    await session.prompt("Keep QUARTZ-471. Reply OK.\n" + "THROWAWAY-FILLER alpha beta gamma delta epsilon ".repeat(1600));
    await session.close();
    session = await open();
    expect(await session.loadSession(id)).toBe(true);
    await session.prompt("Continue the current task; give its token.");
    const summaries = requests.filter((r) => r.summary);
    expect(summaries).toHaveLength(1);
    expect(updates.filter(isCompaction)).toHaveLength(1);
    expect(summaries[0].filler).toBe(true); // Native summary sees the history it replaces.
    expect(requests.at(-1)).toMatchObject({ summary: false, filler: false, token: true });
    expect(requests.at(-1)!.chars).toBeLessThan(summaries[0].chars / 2);
    await session.close();
    session = await open();
    expect(await session.loadSession(id)).toBe(true);
    await session.prompt("Continue after another restart; give the current task token.");
    expect(requests.filter((r) => r.summary)).toHaveLength(1);
    expect(updates.filter(isCompaction)).toHaveLength(1);
    expect(requests.at(-1)).toMatchObject({ summary: false, filler: false, token: true });
    expect(requests.at(-1)!.chars).toBeLessThan(summaries[0].chars / 2);
  } finally {
    await session?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

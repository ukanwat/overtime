import { describe, it, expect } from "vitest";
import { cacheEnv } from "../src/runtime/turn.js";

// Claude helpers use the 5-minute prompt cache (one short job); agents keep Claude's 1-hour default.
describe("prompt cache time", () => {
  it("is 5 minutes for Claude helpers only, and your own setting wins", () => {
    expect(cacheEnv("claude", "helper", {})).toEqual({ CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" });
    for (const kind of ["main", "chat", "reflect", undefined] as const) expect(cacheEnv("claude", kind, {})).toEqual({});
    expect(cacheEnv("codex", "helper", {})).toEqual({});
    expect(cacheEnv("claude", "helper", { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" })).toEqual({});
  });
});

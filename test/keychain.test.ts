import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keychainOpen, replacesForKeychain } from "../src/daemon/keychain.js";

function fake(body: string): string {
  const f = join(mkdtempSync(join(tmpdir(), "ot-kc-")), "security");
  writeFileSync(f, `#!/bin/sh\n${body}\n`);
  chmodSync(f, 0o755);
  return f;
}

describe("keychain check", () => {
  it("is open when security reads the keychain's settings, closed when it fails", async () => {
    expect(await keychainOpen("darwin", fake("exit 0"))).toBe(true);
    expect(await keychainOpen("darwin", fake("echo 'User interaction is not allowed.' >&2; exit 36"))).toBe(false);
  });

  it("can't tell off macOS, without the tool, or when it hangs", async () => {
    expect(await keychainOpen("linux", fake("exit 0"))).toBeUndefined();
    expect(await keychainOpen("darwin", "/nonexistent/security")).toBeUndefined();
    expect(await keychainOpen("darwin", fake("sleep 10"))).toBeUndefined();
  });

  it("replaces only a daemon that can't reach it, from one that can", () => {
    expect(replacesForKeychain(true, false)).toBe(true);
    for (const [m, t] of [[true, true], [false, false], [false, true], [undefined, false], [true, undefined]] as const)
      expect(replacesForKeychain(m, t)).toBe(false);
  });
});

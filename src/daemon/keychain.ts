import { execFile } from "node:child_process";

/**
 * Whether this process can reach the person's login keychain, where the backends keep their sign-ins
 * on macOS. A daemon started outside their login session (at boot before they log in, or over SSH)
 * finds it locked, and stays cut off even after they log in: its backends run on whatever copy they
 * left in a file until that runs out, then every agent "isn't signed in". undefined off macOS, or when
 * it can't tell (the check itself failed to run or took too long): never act on that.
 */
export async function keychainOpen(platform = process.platform, cmd = "security"): Promise<boolean | undefined> {
  if (platform !== "darwin") return undefined;
  return new Promise((resolve) => {
    // Reads only the keychain's settings (no secret). A locked one makes it fail at once.
    execFile(cmd, ["show-keychain-info"], { timeout: 2_000 }, (e: any) => {
      if (!e) return resolve(true);
      resolve(e.killed || e.code === "ENOENT" || typeof e.code !== "number" ? undefined : false);
    });
  });
}

/** A daemon that can reach the keychain takes over from a running one that can't; nothing else does. */
export function replacesForKeychain(mine: boolean | undefined, theirs: boolean | undefined): boolean {
  return mine === true && theirs === false;
}

let cached: { at: number; open: Promise<boolean | undefined> } | null = null;

/** keychainOpen for this daemon's ping, checked at most every 15 seconds. */
export function ownKeychain(): Promise<boolean | undefined> {
  if (!cached || Date.now() - cached.at > 15_000) cached = { at: Date.now(), open: keychainOpen() };
  return cached.open;
}

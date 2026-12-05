import { existsSync } from "node:fs";
import { setPriority } from "node:os";

/**
 * How much lower than the person's own apps agents' work runs (Unix nice). Everything a backend or a
 * watch starts (shells, installs, test runs, builds) inherits it, so a busy machine stays usable for the
 * person and for Overtime itself: agents only get the CPU that's left over, and still all of it when the
 * machine is idle.
 */
export const AGENT_NICE = 10;

/** Run a just-started process (and all it starts from now on) at agents' priority. */
export function lowerPriority(pid: number | undefined): void {
  if (!pid) return;
  try {
    setPriority(pid, AGENT_NICE);
  } catch {
    // Already gone, or not allowed here: it runs at normal priority, as before.
  }
}

const TASKPOLICY = "/usr/sbin/taskpolicy";

/**
 * How to start agents' work on this machine. On macOS a nice value is only a mild nudge: with hundreds of
 * jobs waiting for the CPU, Overtime itself (and the app) still waited behind them. So there it also runs
 * in macOS's "utility" class, below anything the person uses directly, which everything it starts
 * inherits. It still gets all the CPU that's free.
 */
export function agentLaunch(command: string, args: string[], platform = process.platform, has = existsSync): { command: string; args: string[] } {
  if (platform !== "darwin" || !has(TASKPOLICY)) return { command, args };
  return { command: TASKPOLICY, args: ["-c", "utility", command, ...args] };
}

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

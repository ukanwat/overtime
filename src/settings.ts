import { paths } from "./paths.js";
import { readJson, writeJson } from "./fsutil.js";

export interface McpServerConfig {
  name: string;
  /** stdio servers */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** http servers */
  url?: string;
  headers?: Record<string, string>;
}

export interface Settings {
  /** Backend used by new agents unless they say otherwise: claude | codex | gemini | a custom name below. */
  backend: string;
  /** Model id, or null for the backend's own default. */
  model: string | null;
  /** Daily spend cap per agent, in US dollars, counted from the cost the backend itself reports. */
  dailyBudgetUsd: number;
  /** Daily token cap per agent, alongside the dollar cap (null = no token cap). Exact counts from the backend. */
  dailyTokenBudget: number | null;
  /** Longest a single turn may run before Overtime cancels it, in minutes. */
  turnTimeoutMinutes: number;
  /** MCP servers given to every agent. */
  mcpServers: McpServerConfig[];
  /**
   * Paths no agent may write to, enforced by the operating system for everything an agent runs.
   * Empty by default: agents have full access unless you protect something here (e.g. "~/Documents").
   */
  protect: string[];
  /** false: no dreams for any agent unless its own settings turn them on (default on). */
  dream?: boolean;
  /** The older name for dream, still read (dream wins). */
  reflect?: boolean;
  /** Whether Overtime updates itself when a new version is out (see daemon/update.ts). On by default. */
  autoUpdate: boolean;
  /** Whether the person has been asked about starting the daemon at login (asked once). */
  autostartAsked?: boolean;
  /** Extra ACP backends: name -> command line that speaks ACP on stdio. */
  customBackends: Record<string, { command: string; args?: string[] }>;
}

export const DEFAULT_SETTINGS: Settings = {
  backend: "claude",
  model: null,
  dailyBudgetUsd: 100,
  dailyTokenBudget: 100_000_000,
  turnTimeoutMinutes: 180,
  mcpServers: [],
  protect: [],
  autoUpdate: true,
  customBackends: {},
};

/**
 * Settings files written before token caps had a default (version 1) saved every default, so their
 * `dailyTokenBudget: null` means "unset", not "off": they get the default cap. Once saved as version 2,
 * null is an explicit off and is kept.
 */
const SETTINGS_VERSION = 2;

export async function loadSettings(): Promise<Settings> {
  const { settingsVersion, ...s } = await readJson<Partial<Settings> & { settingsVersion?: number }>(paths.settings(), {});
  if ((settingsVersion ?? 1) < 2 && s.dailyTokenBudget === null) delete s.dailyTokenBudget;
  return { ...DEFAULT_SETTINGS, ...s };
}

export async function saveSettings(s: Settings): Promise<void> {
  await writeJson(paths.settings(), { ...s, settingsVersion: SETTINGS_VERSION });
}

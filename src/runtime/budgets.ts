/** Reported daily usage and local caps, not provider subscription quotas. */
export interface DailyUsage {
  usd: number;
  costReported: boolean;
  tokens: number;
  tokensReported?: boolean;
  budgetUsd: number;
  budgetTokens: number | null | undefined;
}
export interface DailyLimit { kind: "usd" | "tokens"; used: number; cap: number; fraction: number }
/** Select the closest known cap by fraction. A zero-dollar cap stops on any reported cost, including zero. */
export function selectedDailyLimit(u: DailyUsage): DailyLimit | null {
  const limits: DailyLimit[] = [];
  if (u.costReported && Number.isFinite(u.usd) && u.usd >= 0 && Number.isFinite(u.budgetUsd) && u.budgetUsd >= 0)
    limits.push({ kind: "usd", used: u.usd, cap: u.budgetUsd, fraction: u.budgetUsd === 0 ? Infinity : u.usd / u.budgetUsd });
  if (u.tokensReported !== false && Number.isFinite(u.tokens) && u.tokens >= 0 && u.budgetTokens != null && Number.isFinite(u.budgetTokens) && u.budgetTokens > 0)
    limits.push({ kind: "tokens", used: u.tokens, cap: u.budgetTokens, fraction: u.tokens / u.budgetTokens });
  return limits.reduce<DailyLimit | null>((best, limit) => !best || limit.fraction > best.fraction ? limit : best, null);
}

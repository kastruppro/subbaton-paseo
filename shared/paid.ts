import type { PaidUsage } from "./contracts.js";

/**
 * Do the paid values allow use beyond the subscription? Mirrors the core's PaidUsage.eligible
 * (Sources/SubBatonCore/PaidUsage.swift) without freshness, which each caller decides for itself.
 * Codex: hasCredits is not false, the balance is not <= 0, and either unlimited or hasCredits true with a balance > 0.
 * Claude: extra usage enabled, utilization < 100, used < monthly limit.
 */
export function paidUsable(paid: PaidUsage): boolean {
  if (paid.kind === "credits") {
    // Signed, optionally with an exponent (a number balance reaches us as String(n)); <= 0 is never usable.
    const amount = paid.balance !== undefined && /^[+-]?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(paid.balance.trim()) ? Number(paid.balance) : undefined;
    if (paid.hasCredits === false || (amount !== undefined && amount <= 0)) return false;
    return paid.unlimited === true || (paid.hasCredits === true && amount !== undefined && amount > 0);
  }
  if (paid.enabled !== true) return false;
  if (paid.utilization !== undefined && paid.utilization >= 100) return false;
  if (paid.monthlyLimit !== undefined && paid.monthlyLimit <= 0) return false;
  if (paid.monthlyLimit !== undefined && paid.usedCredits !== undefined && paid.usedCredits >= paid.monthlyLimit) return false;
  return true;
}

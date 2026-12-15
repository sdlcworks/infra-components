export type Pacing = {
  turnBudgetMs: number;
  failedCallLimit: number;
  retryInitialMs: number;
  retryCeilingMs: number;
  deliveryBackoffInitialMs: number;
  deliveryBackoffCeilingMs: number;
};

export const PACING: Pacing = {
  turnBudgetMs: 300_000,
  failedCallLimit: 5,
  retryInitialMs: 2_000,
  retryCeilingMs: 20_000,
  deliveryBackoffInitialMs: 1_000,
  deliveryBackoffCeilingMs: 30_000,
};

export const RETRY_JITTER_FRACTION = 0.5;

export function retryDelayMs(failed: number, pacing: Pacing, random: () => number = Math.random): number {
  return Math.min(pacing.retryCeilingMs, pacing.retryInitialMs * 2 ** (failed - 1)) * (1 - RETRY_JITTER_FRACTION * random());
}

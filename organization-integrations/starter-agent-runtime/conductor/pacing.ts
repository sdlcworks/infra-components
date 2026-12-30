export type Pacing = {
  deliveryBackoffInitialMs: number;
  deliveryBackoffCeilingMs: number;
};

export const PACING: Pacing = {
  deliveryBackoffInitialMs: 1_000,
  deliveryBackoffCeilingMs: 30_000,
};

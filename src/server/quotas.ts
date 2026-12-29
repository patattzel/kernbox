// Shared with the browser. Only the four object-count quotas use 0 for unlimited.
export function quotaReached(used: number, limit: number): boolean {
  return limit !== 0 && used >= limit;
}

export function formatQuota(limit: number): string {
  return limit === 0 ? "∞" : String(limit);
}

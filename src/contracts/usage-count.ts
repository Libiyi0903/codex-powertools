export function isUsageCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function usageCount(value: unknown) {
  return isUsageCount(value) ? value : null;
}

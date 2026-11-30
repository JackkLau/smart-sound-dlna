export function formatBytes(value: number): string {
  for (const [unit, divisor] of [
    ['GiB', 1024 ** 3],
    ['MiB', 1024 ** 2],
    ['KiB', 1024],
  ] as const) {
    if (value >= divisor) return (value / divisor).toFixed(1) + ' ' + unit;
  }
  return Math.max(0, Math.floor(value)) + ' B';
}

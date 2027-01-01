/**
 * Splits `allowFailure: true` multicall results into successful values plus a
 * failure count. Never use `results.filter(success)` alone on an
 * `allowFailure: true` multicall — a partial RPC blip can drop some indices
 * silently, and the caller has no way to tell "index missing" apart from
 * "not owned"/"not found". Callers must treat `failedCount > 0` as an
 * incomplete result and warn/retry instead of trusting `values` as final.
 */
export function splitMulticallResults<TResult, TValue>(
  results: readonly TResult[],
  extract: (result: TResult) => TValue | null,
): { values: TValue[]; failedCount: number } {
  const values: TValue[] = [];
  let failedCount = 0;
  for (const r of results) {
    const value = extract(r);
    if (value != null) {
      values.push(value);
    } else if ((r as { status?: string }).status === 'failure') {
      failedCount++;
    }
  }
  return { values, failedCount };
}

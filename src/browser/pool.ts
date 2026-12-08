import pLimit from "p-limit";

export type PoolResult<T, R> = { item: T; ok: true; value: R } | { item: T; ok: false; error: unknown };

/** Run `fn` over `items` with at most `concurrency` in flight. Errors are collected, not thrown. */
export async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<Array<PoolResult<T, R>>> {
  const limit = pLimit(Math.max(1, concurrency));
  const settled = await Promise.allSettled(items.map((item) => limit(() => fn(item))));
  return settled.map((s, i): PoolResult<T, R> => {
    const item = items[i]!;
    return s.status === "fulfilled" ? { item, ok: true, value: s.value } : { item, ok: false, error: s.reason };
  });
}

/**
 * A request pace that adapts to the server: it starts at `maxPerSecond`, halves on every rate
 * limit answer (429) and creeps back up by `recoverPerSecond` per successful request. Callers
 * can then run with high concurrency and a generous maximum without hammering a server that
 * pushes back; retrying the 429 itself is left to the HTTP client.
 */
export class AdaptiveRate {
  private rate: number;
  private next = 0;

  constructor(
    private readonly maxPerSecond: number,
    private readonly minPerSecond = Math.min(0.5, maxPerSecond),
    private readonly recoverPerSecond = maxPerSecond / 50,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.rate = maxPerSecond;
  }

  /** Current pace in requests per second. */
  get perSecond(): number {
    return this.rate;
  }

  /** Waits for this request's slot. Slots are handed out in call order. */
  async wait(): Promise<void> {
    const now = this.now();
    const at = Math.max(now, this.next);
    this.next = at + 1000 / this.rate;
    if (at > now) await this.sleep(at - now);
  }

  /** Feeds back a response status. */
  observe(status: number) {
    if (status === 429) this.rate = Math.max(this.minPerSecond, this.rate / 2);
    else if (status < 500) this.rate = Math.min(this.maxPerSecond, this.rate + this.recoverPerSecond);
  }

  /**
   * A fetch that waits for a slot and feeds back the status. `attemptTimeoutMs` limits the
   * request from its slot on: the wait for the slot can be long when many callers poll at once
   * (seen: over a minute while verifying 170 databases), and must not count.
   */
  wrap(fetchFn: typeof fetch, opts: { attemptTimeoutMs?: number } = {}): typeof fetch {
    return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      await this.wait();
      if (opts.attemptTimeoutMs !== undefined) {
        // Given in init, the signal replaces the Request's own, so it includes it.
        const own = [input instanceof Request ? input.signal : undefined, init?.signal].filter((x): x is AbortSignal => !!x);
        init = { ...init, signal: AbortSignal.any([...own, AbortSignal.timeout(opts.attemptTimeoutMs)]) };
      }
      const res = await fetchFn(input, init);
      this.observe(res.status);
      return res;
    }) as typeof fetch;
  }
}

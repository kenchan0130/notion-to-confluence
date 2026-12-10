import { setTimeout as sleep } from "node:timers/promises";
import isNetworkError from "is-network-error";

/**
 * Error codes that mean the connection was never made, so the request never reached the
 * server and sending it again cannot do anything twice. (ETIMEDOUT is left out: Node also uses
 * it for a connection that dies after the request was sent.)
 */
const CONNECT_ERROR_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EADDRNOTAVAIL",
]);

/** Error codes found in an error, its causes and (for AggregateError) its parts. */
function errorCodes(e: unknown, seen = new Set<unknown>()): string[] {
  if (!e || typeof e !== "object" || seen.has(e)) return [];
  seen.add(e);
  const o = e as { code?: unknown; cause?: unknown; errors?: unknown };
  const own = typeof o.code === "string" ? [o.code] : [];
  const parts = Array.isArray(o.errors) ? o.errors.flatMap((x) => errorCodes(x, seen)) : [];
  return [...own, ...errorCodes(o.cause, seen), ...parts];
}

/** The request failed before a connection was made (safe to send again). */
export function isConnectError(e: unknown): boolean {
  return errorCodes(e).some((c) => CONNECT_ERROR_CODES.has(c));
}

/** The first error code in an error's cause chain, for log lines. */
function codeOf(e: unknown): string {
  return errorCodes(e)[0] ?? (e instanceof Error ? e.message : String(e));
}

export interface NetworkGateOptions {
  /** A URL on the same host; any HTTP answer to it means the network is back. */
  probeUrl: string;
  /** Name for log lines, e.g. "Confluence". */
  name: string;
  /** Longest wait for the network before requests fail as before. */
  maxWaitMs: number;
  probeIntervalMs?: number;
  log?: (msg: string) => void;
  /** Injected for tests. */
  probe?: () => Promise<boolean>;
  now?: () => number;
}

/**
 * Pauses every request while the host cannot be reached, instead of failing each one.
 *
 * When a request cannot connect, the gate starts probing the host and holds every request
 * (that one included) until the host answers, then sends them again; a request that never
 * connected was never received, so this is safe for any method. A request that broke after it
 * was sent ("terminated", a reset) may have been received: it is not sent again here, but the
 * gate still checks the network so that the requests after it wait instead of failing too.
 * After `maxWaitMs` without an answer, the waiting requests fail with their original error.
 */
export class NetworkGate {
  private outage?: Promise<boolean>;
  private readonly now: () => number;

  constructor(private readonly opts: NetworkGateOptions) {
    this.now = opts.now ?? Date.now;
  }

  private log(msg: string) {
    (this.opts.log ?? ((m: string) => console.error(m)))(msg);
  }

  private async probe(): Promise<boolean> {
    if (this.opts.probe) return this.opts.probe();
    try {
      await fetch(this.opts.probeUrl, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10_000) });
      return true;
    } catch {
      return false;
    }
  }

  /** Starts (or joins) a wait for the host; resolves true when it answers, false on giving up. */
  private waitForHost(cause: unknown): Promise<boolean> {
    this.outage ??= (async () => {
      const started = this.now();
      const interval = this.opts.probeIntervalMs ?? 15_000;
      let announced = false;
      try {
        for (;;) {
          if (await this.probe()) {
            if (announced) this.log(`network: ${this.opts.name} answers again after ${Math.round((this.now() - started) / 1000)}s; resuming`);
            return true;
          }
          if (!announced) {
            this.log(
              `network: cannot reach ${this.opts.name} (${codeOf(cause)}); pausing requests until it answers ` +
                `(up to ${Math.round(this.opts.maxWaitMs / 60_000)} min)`,
            );
            announced = true;
          }
          if (this.now() - started >= this.opts.maxWaitMs) {
            this.log(`network: ${this.opts.name} still unreachable after ${Math.round(this.opts.maxWaitMs / 60_000)} min; failing the waiting requests`);
            return false;
          }
          await sleep(interval);
        }
      } finally {
        this.outage = undefined;
      }
    })();
    return this.outage;
  }

  /**
   * `attemptTimeoutMs` limits each attempt (response and body), not the wait for the network;
   * give it instead of a caller's own timeout, which would also run during the wait.
   */
  wrap(fetchFn: typeof fetch, wrapOpts: { attemptTimeoutMs?: number } = {}): typeof fetch {
    return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      // This request's own limit too: the host may answer the probe while this request still
      // cannot connect, and that must neither loop for ever nor resend without a pause.
      let firstFailure: number | undefined;
      for (;;) {
        // Do not add to the failures while a wait is on.
        if (this.outage) await this.outage;
        try {
          const timeout = wrapOpts.attemptTimeoutMs === undefined ? undefined : AbortSignal.timeout(wrapOpts.attemptTimeoutMs);
          const signal = timeout && init?.signal ? AbortSignal.any([init.signal, timeout]) : (timeout ?? init?.signal);
          return await fetchFn(input, signal ? { ...init, signal } : init);
        } catch (e) {
          if (init?.signal?.aborted) throw e;
          if (isConnectError(e)) {
            const now = this.now();
            if (firstFailure === undefined) firstFailure = now;
            else {
              if (now - firstFailure >= this.opts.maxWaitMs) throw e;
              await sleep(this.opts.probeIntervalMs ?? 15_000);
            }
            if (await this.waitForHost(e)) continue;
            throw e;
          }
          // Possibly received: leave the retry to the caller, but hold the requests after it.
          if (isNetworkError(e)) await this.waitForHost(e);
          throw e;
        }
      }
    }) as typeof fetch;
  }
}

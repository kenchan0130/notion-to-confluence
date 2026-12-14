import { setTimeout as sleep } from "node:timers/promises";
import { APIErrorCode, Client, type Logger, RequestTimeoutError, UnknownHTTPResponseError, isNotionClientError } from "@notionhq/client";
import pRetry from "p-retry";
import { AdaptiveRate } from "../util/adaptive-rate.js";
import { NetworkGate, isConnectError } from "../util/network-gate.js";

/** Time allowed for one HTTP attempt; a slow attempt is cut off and retried. */
const ATTEMPT_TIMEOUT_MS = 60_000;
/** Time `retryTransient` may spend on one request, attempts and back-off included. */
const RETRY_BUDGET_MS = 4 * 60_000;
/** Longest pause for api.notion.com to answer again after a connection failure (see NetworkGate). */
const DEFAULT_NETWORK_WAIT_MS = 30 * 60_000;

/**
 * The SDK's timeout for one request. Its timer does not abort the fetch, it only stops waiting,
 * so it must outlast the whole retry budget and a network wait, or it would leave them running
 * for no one. The budget is checked before each retry, so the last back-off (at most 30 s) and
 * attempt can run past it.
 */
function sdkTimeoutMs(networkMaxWaitMs: number): number {
  return networkMaxWaitMs + RETRY_BUDGET_MS + 30_000 + ATTEMPT_TIMEOUT_MS + 30_000;
}

/**
 * Notion client with a global, adaptive request pace (~3 req/s is Notion's average
 * limit). 429 / Retry-After handling is done by the SDK's built-in retry; gateway errors,
 * timeouts and dropped connections, which the SDK does not retry, by `retryTransient`.
 */
export function createNotionClient(opts: {
  token: string;
  apiVersion: string;
  requestsPerSecond: number;
  networkMaxWaitMs?: number;
  /** A gate shared with other requests of the run (file downloads); one is made if not given. */
  networkGate?: NetworkGate;
  log?: (message: string) => void;
  /**
   * Also drop the SDK's warning for "not shared with the integration" (object_not_found): for
   * callers that ask whether the integration sees an id, where that answer is expected and
   * reported by the caller.
   */
  quietNotShared?: boolean;
}): Client {
  const networkMaxWaitMs = opts.networkMaxWaitMs ?? DEFAULT_NETWORK_WAIT_MS;
  // Notion allows about 3 requests per second on average; slow down further on 429.
  // Each retry takes a slot of its own, so retries count against the pace.
  const retried = retryTransient(new AdaptiveRate(opts.requestsPerSecond).wrap(fetch), {
    ...(opts.log ? { onRetry: (m: string) => opts.log!(`notion: ${m}`) } : {}),
  });
  // Outside the retries, so that their attempt timeouts do not run while the network is down.
  const gate = opts.networkGate ?? createNotionNetworkGate({ networkMaxWaitMs, ...(opts.log ? { log: opts.log } : {}) });
  const throttledFetch = gate.wrap(retried);
  return new Client({
    auth: opts.token,
    notionVersion: opts.apiVersion,
    fetch: throttledFetch,
    timeoutMs: sdkTimeoutMs(networkMaxWaitMs),
    retry: { maxRetries: 8 },
    logger: quietExpectedErrorsLogger((level, message, extraInfo) => console.error(`@notionhq/client ${level}: ${message}`, extraInfo), {
      notShared: opts.quietNotShared ?? false,
    }),
  });
}

/**
 * The network gate for Notion: pauses every request while api.notion.com cannot be reached.
 * Give the same gate to the client and to file downloads, so that both wait together.
 */
export function createNotionNetworkGate(opts: { networkMaxWaitMs?: number; log?: (message: string) => void } = {}): NetworkGate {
  return new NetworkGate({
    probeUrl: "https://api.notion.com/v1/",
    name: "Notion",
    maxWaitMs: opts.networkMaxWaitMs ?? DEFAULT_NETWORK_WAIT_MS,
    ...(opts.log ? { log: opts.log } : {}),
  });
}

/**
 * Statuses from the proxy in front of the Notion API (502 and 504, and Cloudflare's 520–524)
 * that say nothing about the request itself. The SDK retries only 429 and 529 for every method,
 * and 500 and 503 for GET and DELETE; it gives up on these at once (observed: an HTML 502 from
 * Notion's edge proxy).
 */
const GATEWAY_STATUSES = new Set([502, 504, 520, 521, 522, 523, 524]);
/** Retried by the SDK for GET and DELETE only; reads such as data source queries are POST. */
const SERVER_STATUSES = new Set([500, 503]);

function isTransientStatus(status: number, method: string): boolean {
  if (GATEWAY_STATUSES.has(status)) return true;
  return SERVER_STATUSES.has(status) && method !== "GET" && method !== "DELETE";
}

class TransientStatusError extends Error {
  constructor(readonly response: Response) {
    super(`transient HTTP ${response.status}`);
  }
}

/** Retry-After in milliseconds (delta-seconds or an HTTP date), if the response has one. */
export function retryAfterMs(res: Response, now = Date.now()): number | undefined {
  const v = res.headers.get("retry-after");
  if (!v) return undefined;
  if (/^\d+$/.test(v.trim())) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * A fetch that retries transient gateway statuses, attempt timeouts and network errors (but not
 * failed connects, which the network gate handles) with exponential back-off (or the server's Retry-After). The export only reads, so retrying every
 * method is safe. When the retries run out, the last response is returned so the SDK reports it
 * as usual.
 */
export function retryTransient(
  fetchFn: typeof fetch,
  opts: { retries?: number; minTimeout?: number; attemptTimeoutMs?: number; budgetMs?: number; onRetry?: (message: string) => void } = {},
): typeof fetch {
  const onRetry = opts.onRetry ?? ((m: string) => console.error(`notion: ${m}`));
  const maxTimeout = 30_000;
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const outer = init?.signal ?? undefined;
    try {
      return await pRetry(
        async () => {
          const timeout = AbortSignal.timeout(opts.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS);
          const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
          const res = await fetchFn(input, { ...init, signal });
          if (isTransientStatus(res.status, method)) throw new TransientStatusError(res);
          return res;
        },
        {
          retries: opts.retries ?? 5,
          minTimeout: opts.minTimeout ?? 1000,
          maxTimeout,
          maxRetryTime: opts.budgetMs ?? RETRY_BUDGET_MS,
          // Stops the back-off too when the caller aborts.
          ...(outer ? { signal: outer } : {}),
          // Called only while a retry can still follow (retries and time left, a retriable error).
          shouldRetry: async ({ error, attemptNumber, retryDelay }) => {
            if (outer?.aborted) return false;
            // Not reaching the host at all is the network gate's job (it pauses every request).
            if (isConnectError(error)) return false;
            const advised = error instanceof TransientStatusError ? retryAfterMs(error.response) : undefined;
            // p-retry waits retryDelay after this; top it up to what the server asked for.
            const extra = advised === undefined ? 0 : Math.max(0, Math.min(advised, maxTimeout) - retryDelay);
            onRetry(`${method} failed (${error.message}); retrying in ${Math.round((retryDelay + extra) / 1000)}s (attempt ${attemptNumber + 1})`);
            if (extra) await sleep(extra, undefined, outer ? { signal: outer } : {});
            return true;
          },
        },
      );
    } catch (e) {
      if (e instanceof TransientStatusError) return e.response;
      throw e;
    }
  }) as typeof fetch;
}

const TRANSIENT_API_CODES = new Set<string>([
  APIErrorCode.RateLimited,
  APIErrorCode.InternalServerError,
  APIErrorCode.ServiceOverload,
  APIErrorCode.ServiceUnavailable,
  APIErrorCode.GatewayTimeout,
]);

/**
 * Whether a failed Notion call may succeed when made again: server and gateway errors,
 * rate limits, timeouts, and anything that is not a Notion API answer (a dropped connection).
 * Client errors (not found, validation, permissions) are not: they fail the same way next time.
 */
export function isTransientNotionError(e: unknown): boolean {
  if (!isNotionClientError(e)) return true;
  if (RequestTimeoutError.isRequestTimeoutError(e)) return true;
  if (UnknownHTTPResponseError.isUnknownHTTPResponseError(e)) return e.status >= 500 || e.status === 429;
  return TRANSIENT_API_CODES.has(e.code);
}

/**
 * Root ids may be pages or databases; the exporter probes with pages.retrieve first.
 * Drop the SDK's warning for that expected "is a database, not a page" failure, and with
 * `notShared` for "not shared with the integration" (object_not_found) too. restricted_resource
 * still prints: it also means a capability the integration lacks.
 */
export function quietExpectedErrorsLogger(inner: Logger, opts: { notShared?: boolean } = {}): Logger {
  return (level, message, extraInfo) => {
    const msg = String((extraInfo as { message?: unknown }).message ?? "");
    const code = (extraInfo as { code?: unknown }).code;
    if (code === "validation_error" && /is a (database|page), not a (page|database)/.test(msg)) return;
    if (opts.notShared && code === "object_not_found") return;
    inner(level, message, extraInfo);
  };
}

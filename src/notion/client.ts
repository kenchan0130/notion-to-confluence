import { Client, type Logger } from "@notionhq/client";
import pRetry from "p-retry";
import { AdaptiveRate } from "../util/adaptive-rate.js";

/**
 * Notion client with a global, adaptive request pace (~3 req/s is Notion's average
 * limit). 429 / Retry-After handling is done by the SDK's built-in retry; gateway errors and
 * dropped connections, which the SDK does not retry, by `retryTransient`.
 */
export function createNotionClient(opts: {
  token: string;
  apiVersion: string;
  requestsPerSecond: number;
}): Client {
  // Notion allows about 3 requests per second on average; slow down further on 429.
  // Each retry takes a slot of its own, so retries count against the pace.
  const throttledFetch = retryTransient(new AdaptiveRate(opts.requestsPerSecond).wrap(fetch));
  return new Client({
    auth: opts.token,
    notionVersion: opts.apiVersion,
    fetch: throttledFetch,
    retry: { maxRetries: 8 },
    logger: quietTypeProbeLogger((level, message, extraInfo) => console.error(`@notionhq/client ${level}: ${message}`, extraInfo)),
  });
}

/**
 * Statuses from the proxy in front of the Notion API (502 and 504, and Cloudflare's 520–524)
 * that say nothing about the request itself. The SDK retries only 429, 529 and, for GET,
 * 500 and 503; it gives up on these at once (observed: an HTML 502 from Notion's edge proxy).
 */
const TRANSIENT_STATUSES = new Set([502, 504, 520, 521, 522, 523, 524]);

class TransientStatusError extends Error {
  constructor(readonly response: Response) {
    super(`transient HTTP ${response.status}`);
  }
}

/**
 * A fetch that retries transient gateway statuses and network errors with exponential back-off.
 * The export only reads, so retrying every method (data source queries are POST) is safe. When
 * the retries run out, the last response is returned so the SDK reports it as usual.
 */
export function retryTransient(
  fetchFn: typeof fetch,
  opts: { retries?: number; minTimeout?: number; onRetry?: (message: string) => void } = {},
): typeof fetch {
  const onRetry = opts.onRetry ?? ((m: string) => console.error(`notion: ${m}`));
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    try {
      return await pRetry(
        async () => {
          const res = await fetchFn(input, init);
          if (TRANSIENT_STATUSES.has(res.status)) throw new TransientStatusError(res);
          return res;
        },
        {
          retries: opts.retries ?? 5,
          minTimeout: opts.minTimeout ?? 1000,
          maxTimeout: 30_000,
          // Called only while a retry can still follow (retries left, a retriable error).
          shouldRetry: ({ error, attemptNumber, retryDelay }) => {
            // The SDK's own timeout aborts the request: retrying with that signal cannot succeed.
            if (init?.signal?.aborted) return false;
            onRetry(`${error.message}; retrying in ${Math.round(retryDelay / 1000)}s (attempt ${attemptNumber + 1})`);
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

/**
 * Root ids may be pages or databases; the exporter probes with pages.retrieve first.
 * Drop the SDK's warning for that expected "is a database, not a page" failure.
 */
export function quietTypeProbeLogger(inner: Logger): Logger {
  return (level, message, extraInfo) => {
    const msg = String((extraInfo as { message?: unknown }).message ?? "");
    if ((extraInfo as { code?: unknown }).code === "validation_error" && /is a (database|page), not a (page|database)/.test(msg)) return;
    inner(level, message, extraInfo);
  };
}

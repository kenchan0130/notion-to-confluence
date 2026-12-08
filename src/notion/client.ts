import { Client, type Logger } from "@notionhq/client";
import { AdaptiveRate } from "../util/adaptive-rate.js";

/**
 * Notion client with a global, adaptive request pace (~3 req/s is Notion's average
 * limit). 429 / Retry-After handling is done by the SDK's built-in retry.
 */
export function createNotionClient(opts: {
  token: string;
  apiVersion: string;
  requestsPerSecond: number;
}): Client {
  // Notion allows about 3 requests per second on average; slow down further on 429.
  const throttledFetch = new AdaptiveRate(opts.requestsPerSecond).wrap(fetch);
  return new Client({
    auth: opts.token,
    notionVersion: opts.apiVersion,
    fetch: throttledFetch,
    retry: { maxRetries: 8 },
    logger: quietTypeProbeLogger((level, message, extraInfo) => console.error(`@notionhq/client ${level}: ${message}`, extraInfo)),
  });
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

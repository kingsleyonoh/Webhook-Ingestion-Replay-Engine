/**
 * HTTP client for webhook delivery with timeout, redirect SSRF protection,
 * and bounded streaming response body reads.
 *
 * - Re-validates URL + DNS on initial URL AND every redirect hop.
 * - Strips sensitive headers on cross-origin redirects.
 * - Keeps AbortController timeout active throughout headers AND body read.
 * - Reads at most 4KB from response stream before canceling, preventing OOM.
 */

import { resolveAndValidateUrl, type LookupFn } from "../lib/url-validator.js";

/** Maximum response body size to store (4KB) */
const MAX_RESPONSE_BODY_BYTES = 4096;

/** HTTP status codes that indicate a redirect */
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

/** Headers stripped when following a cross-origin redirect */
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-klevar-docs-secret",
]);

export interface DeliveryResult {
  /** HTTP status code (0 if no response received — timeout/network error) */
  statusCode: number;
  /** Response body, truncated to 4KB */
  responseBody: string;
  /** Round-trip duration in milliseconds */
  durationMs: number;
  /** Error message if delivery failed at the transport level */
  error?: string;
}

const SENSITIVE_REDIRECT_HEADER_PATTERN =
  /(?:secret|token|auth|api[-_]?key|sig|cookie|passwd|password|credential)/i;

function stripSensitiveHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      !SENSITIVE_REDIRECT_HEADERS.has(lower) &&
      !SENSITIVE_REDIRECT_HEADER_PATTERN.test(lower)
    ) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

/**
 * Incrementally read at most `maxBytes` from a fetch Response body and
 * immediately cancel the remaining stream to prevent unbounded OOM buffering.
 */
async function readBoundedResponseText(
  response: Response,
  maxBytes: number
): Promise<string> {
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let collected = 0;

  try {
    while (collected < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - collected;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        collected += value.byteLength;
      } else {
        chunks.push(value.subarray(0, remaining));
        collected += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, collected).toString("utf8").slice(0, maxBytes);
}

/**
 * Deliver a webhook payload to a destination URL.
 *
 * - Re-validates SSRF safety on initial request AND every redirect hop.
 * - Follows redirects manually up to `maxRedirects` (default 3).
 * - Keeps timeout active through the entire response body read.
 * - Reads and stores at most 4KB of response body.
 *
 * Returns a DeliveryResult — never throws.
 */
export async function deliverWebhook(params: {
  url: string;
  method: string;
  headers: Record<string, string>;
  payload: unknown;
  timeoutMs: number;
  maxRedirects?: number;
  lookupFn?: LookupFn;
}): Promise<DeliveryResult> {
  const { method, payload, timeoutMs, lookupFn } = params;
  const maxRedirects = params.maxRedirects ?? 3;
  const body = JSON.stringify(payload);

  const startMs = performance.now();

  let currentUrl = params.url;
  let currentHeaders = { ...params.headers };
  let redirectCount = 0;

  try {
    while (true) {
      // SSRF validation on initial URL AND every redirect target
      try {
        await resolveAndValidateUrl(currentUrl, lookupFn);
      } catch (err) {
        return {
          statusCode: 0,
          responseBody: "",
          durationMs: Math.round(performance.now() - startMs),
          error:
            err instanceof Error
              ? `SSRF blocked: ${err.message}`
              : "SSRF blocked: unsafe URL",
        };
      }

      const elapsed = performance.now() - startMs;
      const remainingMs = timeoutMs - elapsed;

      if (remainingMs <= 0) {
        return {
          statusCode: 0,
          responseBody: "",
          durationMs: Math.round(performance.now() - startMs),
          error: "Request timeout: time budget exhausted during redirects",
        };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remainingMs);

      try {
        const response = await fetch(currentUrl, {
          method,
          headers: currentHeaders,
          body,
          signal: controller.signal,
          redirect: "manual",
        });

        // Handle redirect
        if (REDIRECT_CODES.has(response.status)) {
          const location = response.headers.get("location");
          await response.body?.cancel?.().catch(() => {});

          redirectCount++;
          if (redirectCount > maxRedirects) {
            return {
              statusCode: 0,
              responseBody: "",
              durationMs: Math.round(performance.now() - startMs),
              error: `Too many redirects (max ${maxRedirects})`,
            };
          }

          if (!location) {
            return {
              statusCode: 0,
              responseBody: "",
              durationMs: Math.round(performance.now() - startMs),
              error: "Redirect response missing Location header",
            };
          }

          const prevOrigin = new URL(currentUrl).origin;
          const nextUrlObj = new URL(location, currentUrl);
          if (nextUrlObj.origin !== prevOrigin) {
            currentHeaders = stripSensitiveHeaders(currentHeaders);
          }

          currentUrl = nextUrlObj.toString();
          continue;
        }

        // Non-redirect response — read bounded body WHILE timeout is still active
        const responseBody = await readBoundedResponseText(
          response,
          MAX_RESPONSE_BODY_BYTES
        );

        return {
          statusCode: response.status,
          responseBody,
          durationMs: Math.round(performance.now() - startMs),
        };
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (err: unknown) {
    const durationMs = Math.round(performance.now() - startMs);
    const message =
      err instanceof Error ? err.message : "Unknown delivery error";

    const isTimeout =
      (err instanceof DOMException && err.name === "AbortError") ||
      message.includes("abort");

    return {
      statusCode: 0,
      responseBody: "",
      durationMs,
      error: isTimeout ? `Request timeout after ${durationMs}ms` : message,
    };
  }
}

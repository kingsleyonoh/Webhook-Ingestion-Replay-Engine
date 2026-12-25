/**
 * Signature verification for incoming webhooks.
 * Supports HMAC-SHA256 (raw hex, sha256=<hex>, Stripe t=<ts>,v1=<hex>),
 * HMAC-SHA1 (raw hex, sha1=<hex>), RSA-SHA256 (base64 PKCS#1 v1.5), and `none`.
 *
 * Uses timing-safe comparison and fails closed on unknown algorithms or
 * missing credentials.
 */

import crypto from "node:crypto";

export interface VerifySignatureParams {
  rawBody: Buffer;
  signatureHeader: string;
  signingSecret: string;
  algorithm: "hmac-sha256" | "hmac-sha1" | "rsa-sha256" | "none";
  /** Extracted timestamp from header (milliseconds since epoch). */
  timestampMs?: number;
  /** Max signature age/skew in ms (default 300000 = 5 min). Set to 0 to disable. */
  toleranceMs?: number;
}

interface ParsedStripeSignature {
  timestampRaw: string;
  timestampMs: number;
  v1Signatures: string[];
}

/**
 * Strip common algorithm prefixes from signature headers.
 * GitHub sends `sha1=abc123` / `sha256=abc123`.
 */
function stripPrefix(signature: string): string {
  if (signature.startsWith("sha256=")) {
    return signature.slice(7);
  }
  if (signature.startsWith("sha1=")) {
    return signature.slice(5);
  }
  return signature;
}

/**
 * Parse a Stripe-style `Stripe-Signature` header (`t=<unix_seconds>,v1=<hex>[,v1=<hex>...]`).
 * Returns null if the header is not in Stripe format.
 */
export function parseStripeSignatureHeader(
  headerValue: string
): ParsedStripeSignature | null {
  if (!headerValue || !headerValue.includes("t=") || !headerValue.includes("v1=")) {
    return null;
  }

  let timestampRaw: string | null = null;
  const v1Signatures: string[] = [];

  for (const part of headerValue.split(",")) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();

    if (key === "t") {
      // Reject duplicate or malformed t= parameters (prevents replay-window smuggling)
      if (timestampRaw !== null || !/^\d+$/.test(val)) {
        return null;
      }
      timestampRaw = val;
    } else if (key === "v1" && val.length > 0) {
      v1Signatures.push(val);
    }
  }

  if (!timestampRaw || v1Signatures.length === 0) {
    return null;
  }

  const seconds = Number(timestampRaw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }

  return {
    timestampRaw,
    timestampMs: seconds * 1000,
    v1Signatures,
  };
}

function timingSafeHexEqual(expectedHex: string, providedHex: string): boolean {
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "utf8");
  const providedBuf = Buffer.from(providedHex.toLowerCase(), "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function verifyRsaSha256(
  rawBody: Buffer,
  signatureHeader: string,
  publicKeyPem: string
): boolean {
  try {
    const signature = Buffer.from(stripPrefix(signatureHeader), "base64");
    if (signature.length === 0) return false;
    return crypto.verify(
      "RSA-SHA256",
      rawBody,
      {
        key: publicKeyPem,
        padding: crypto.constants.RSA_PKCS1_PADDING,
      },
      signature
    );
  } catch {
    return false;
  }
}

/**
 * Verify a webhook signature against the raw body using the configured algorithm.
 *
 * @returns true if signature is valid (or algorithm is `none`), false otherwise
 */
export function verifySignature(params: VerifySignatureParams): boolean {
  const {
    rawBody,
    signatureHeader,
    signingSecret,
    algorithm,
    timestampMs,
    toleranceMs,
  } = params;

  // No verification required
  if (algorithm === "none") {
    return true;
  }

  // Fail closed if verification is configured but header or secret is missing
  if (!signatureHeader || !signingSecret) {
    return false;
  }

  const stripeParsed =
    algorithm === "hmac-sha256"
      ? parseStripeSignatureHeader(signatureHeader)
      : null;

  // When Stripe-format signature is parsed, reject any mismatch against an
  // externally supplied timestampMs and always validate the signed timestamp.
  if (
    stripeParsed &&
    timestampMs !== undefined &&
    timestampMs !== stripeParsed.timestampMs
  ) {
    return false;
  }

  const effectiveTimestampMs = stripeParsed?.timestampMs ?? timestampMs;

  // Timestamp tolerance check: reject both stale AND far-future signatures
  if (
    effectiveTimestampMs !== undefined &&
    toleranceMs !== undefined &&
    toleranceMs > 0
  ) {
    const skew = Math.abs(Date.now() - effectiveTimestampMs);
    if (skew > toleranceMs) {
      return false;
    }
  }

  if (algorithm === "rsa-sha256") {
    return verifyRsaSha256(rawBody, signatureHeader, signingSecret);
  }

  // Stripe t=<ts>,v1=<hex> scheme: HMAC-SHA256 over `${t}.${rawBody}`
  if (stripeParsed) {
    const signedPayload = Buffer.concat([
      Buffer.from(`${stripeParsed.timestampRaw}.`, "utf8"),
      rawBody,
    ]);
    const expectedHex = crypto
      .createHmac("sha256", signingSecret)
      .update(signedPayload)
      .digest("hex");

    return stripeParsed.v1Signatures.some((sig) =>
      timingSafeHexEqual(expectedHex, sig)
    );
  }

  // Explicit algorithm mapping — fail closed on any unknown algorithm
  let cryptoAlgo: "sha256" | "sha1";
  if (algorithm === "hmac-sha256") {
    cryptoAlgo = "sha256";
  } else if (algorithm === "hmac-sha1") {
    cryptoAlgo = "sha1";
  } else {
    return false;
  }

  const expectedHex = crypto
    .createHmac(cryptoAlgo, signingSecret)
    .update(rawBody)
    .digest("hex");

  const providedHex = stripPrefix(signatureHeader);

  return timingSafeHexEqual(expectedHex, providedHex);
}

/**
 * Extract a timestamp from a signature header value.
 * Supports Stripe-style format: `t=1234567890,v1=abc...`
 *
 * @returns Timestamp in milliseconds, or undefined if not parseable.
 */
export function extractTimestampFromHeader(
  headerValue: string
): number | undefined {
  if (!headerValue) {
    return undefined;
  }

  // Stripe format: t=<unix_seconds>,v1=<sig> — reject duplicate or malformed t= fields
  let timestampRaw: string | null = null;
  for (const part of headerValue.split(",")) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key === "t") {
      if (timestampRaw !== null || !/^\d+$/.test(val)) {
        return undefined;
      }
      timestampRaw = val;
    }
  }

  if (!timestampRaw) {
    return undefined;
  }

  const seconds = Number(timestampRaw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }

  return seconds * 1000; // Convert to milliseconds
}

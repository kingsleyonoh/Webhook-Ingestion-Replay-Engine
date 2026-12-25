/**
 * Unit tests for HMAC signature verification module.
 * Tests: valid SHA-256 sig accepted, valid SHA-1 sig accepted,
 *        invalid sig rejected, `none` algo skips verification.
 */

import { describe, it, expect } from "vitest";
import crypto from "node:crypto";

describe("Signature Verification (src/ingestion/signature.ts)", () => {
  const signingSecret = "whsec_test_secret_key_1234567890";
  const rawBody = Buffer.from(JSON.stringify({ event: "test", data: { id: 1 } }));

  describe("HMAC-SHA256", () => {
    it("should accept a valid SHA-256 signature", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const expectedSig = crypto
        .createHmac("sha256", signingSecret)
        .update(rawBody)
        .digest("hex");

      const result = verifySignature({
        rawBody,
        signatureHeader: expectedSig,
        signingSecret,
        algorithm: "hmac-sha256",
      });

      expect(result).toBe(true);
    });

    it("should reject an invalid SHA-256 signature", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const result = verifySignature({
        rawBody,
        signatureHeader: "deadbeef1234567890abcdef1234567890abcdef1234567890abcdef12345678",
        signingSecret,
        algorithm: "hmac-sha256",
      });

      expect(result).toBe(false);
    });

    it("should reject a tampered body with valid format signature", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      // Sign original body
      const sig = crypto
        .createHmac("sha256", signingSecret)
        .update(rawBody)
        .digest("hex");

      // Verify with different body
      const tamperedBody = Buffer.from(JSON.stringify({ event: "tampered" }));
      const result = verifySignature({
        rawBody: tamperedBody,
        signatureHeader: sig,
        signingSecret,
        algorithm: "hmac-sha256",
      });

      expect(result).toBe(false);
    });
  });

  describe("HMAC-SHA1", () => {
    it("should accept a valid SHA-1 signature", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const expectedSig = crypto
        .createHmac("sha1", signingSecret)
        .update(rawBody)
        .digest("hex");

      const result = verifySignature({
        rawBody,
        signatureHeader: expectedSig,
        signingSecret,
        algorithm: "hmac-sha1",
      });

      expect(result).toBe(true);
    });

    it("should accept a SHA-1 signature with sha1= prefix (GitHub format)", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const expectedSig = crypto
        .createHmac("sha1", signingSecret)
        .update(rawBody)
        .digest("hex");

      const result = verifySignature({
        rawBody,
        signatureHeader: `sha1=${expectedSig}`,
        signingSecret,
        algorithm: "hmac-sha1",
      });

      expect(result).toBe(true);
    });

    it("should reject an invalid SHA-1 signature", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const result = verifySignature({
        rawBody,
        signatureHeader: "deadbeef1234567890abcdef12345678deadbeef",
        signingSecret,
        algorithm: "hmac-sha1",
      });

      expect(result).toBe(false);
    });
  });

  describe("none algorithm", () => {
    it("should skip verification and return true when algorithm is none", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const result = verifySignature({
        rawBody,
        signatureHeader: "",
        signingSecret: "",
        algorithm: "none",
      });

      expect(result).toBe(true);
    });

    it("should return true for none even with garbage signature value", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const result = verifySignature({
        rawBody,
        signatureHeader: "some-garbage-value",
        signingSecret: "unused",
        algorithm: "none",
      });

      expect(result).toBe(true);
    });
  });

  describe("RSA-SHA256", () => {
    it("should accept a valid base64 RSA-SHA256 signature", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );
      const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
      });
      const publicKeyPem = publicKey.export({
        type: "spki",
        format: "pem",
      }) as string;
      const signature = crypto
        .sign("RSA-SHA256", rawBody, {
          key: privateKey,
          padding: crypto.constants.RSA_PKCS1_PADDING,
        })
        .toString("base64");

      const result = verifySignature({
        rawBody,
        signatureHeader: signature,
        signingSecret: publicKeyPem,
        algorithm: "rsa-sha256",
      });

      expect(result).toBe(true);
    });

    it("should reject a tampered body with a valid RSA-SHA256 signature", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );
      const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
      });
      const publicKeyPem = publicKey.export({
        type: "spki",
        format: "pem",
      }) as string;
      const signature = crypto
        .sign("RSA-SHA256", rawBody, {
          key: privateKey,
          padding: crypto.constants.RSA_PKCS1_PADDING,
        })
        .toString("base64");

      const result = verifySignature({
        rawBody: Buffer.from(JSON.stringify({ event: "tampered" })),
        signatureHeader: signature,
        signingSecret: publicKeyPem,
        algorithm: "rsa-sha256",
      });

      expect(result).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("should handle empty body for SHA-256", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const emptyBody = Buffer.from("");
      const sig = crypto
        .createHmac("sha256", signingSecret)
        .update(emptyBody)
        .digest("hex");

      const result = verifySignature({
        rawBody: emptyBody,
        signatureHeader: sig,
        signingSecret,
        algorithm: "hmac-sha256",
      });

      expect(result).toBe(true);
    });

    it("should accept SHA-256 signature with sha256= prefix", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const expectedSig = crypto
        .createHmac("sha256", signingSecret)
        .update(rawBody)
        .digest("hex");

      const result = verifySignature({
        rawBody,
        signatureHeader: `sha256=${expectedSig}`,
        signingSecret,
        algorithm: "hmac-sha256",
      });

      expect(result).toBe(true);
    });
  });

  describe("Stripe t=...,v1= signature verification", () => {
    it("should accept a valid Stripe t=...,v1=... signature over `${t}.${rawBody}`", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const ts = Math.floor(Date.now() / 1000);
      const signedPayload = Buffer.concat([
        Buffer.from(`${ts}.`, "utf8"),
        rawBody,
      ]);
      const v1 = crypto
        .createHmac("sha256", signingSecret)
        .update(signedPayload)
        .digest("hex");

      const result = verifySignature({
        rawBody,
        signatureHeader: `t=${ts},v1=${v1}`,
        signingSecret,
        algorithm: "hmac-sha256",
        toleranceMs: 300_000,
      });

      expect(result).toBe(true);
    });

    it("should accept when any of multiple v1 signatures matches (key rotation)", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const ts = Math.floor(Date.now() / 1000);
      const signedPayload = Buffer.concat([
        Buffer.from(`${ts}.`, "utf8"),
        rawBody,
      ]);
      const validV1 = crypto
        .createHmac("sha256", signingSecret)
        .update(signedPayload)
        .digest("hex");

      const result = verifySignature({
        rawBody,
        signatureHeader: `t=${ts},v1=${"0".repeat(64)},v1=${validV1}`,
        signingSecret,
        algorithm: "hmac-sha256",
        toleranceMs: 300_000,
      });

      expect(result).toBe(true);
    });

    it("should reject Stripe signature with tampered body, stale timestamp, or far-future timestamp", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const nowSec = Math.floor(Date.now() / 1000);
      const sign = (ts: number, body: Buffer) =>
        crypto
          .createHmac("sha256", signingSecret)
          .update(Buffer.concat([Buffer.from(`${ts}.`, "utf8"), body]))
          .digest("hex");

      // Tampered body
      expect(
        verifySignature({
          rawBody: Buffer.from('{"tampered":true}'),
          signatureHeader: `t=${nowSec},v1=${sign(nowSec, rawBody)}`,
          signingSecret,
          algorithm: "hmac-sha256",
          toleranceMs: 300_000,
        })
      ).toBe(false);

      // Stale timestamp (10 min old)
      const oldTs = nowSec - 600;
      expect(
        verifySignature({
          rawBody,
          signatureHeader: `t=${oldTs},v1=${sign(oldTs, rawBody)}`,
          signingSecret,
          algorithm: "hmac-sha256",
          toleranceMs: 300_000,
        })
      ).toBe(false);

      // Far-future timestamp (10 min ahead)
      const futureTs = nowSec + 600;
      expect(
        verifySignature({
          rawBody,
          signatureHeader: `t=${futureTs},v1=${sign(futureTs, rawBody)}`,
          signingSecret,
          algorithm: "hmac-sha256",
          toleranceMs: 300_000,
        })
      ).toBe(false);
    });

    it("should fail closed on unknown algorithm instead of downgrading to sha1", async () => {
      const { verifySignature } = await import(
        "../../../src/ingestion/signature.js"
      );

      const sha1Sig = crypto
        .createHmac("sha1", signingSecret)
        .update(rawBody)
        .digest("hex");

      const result = verifySignature({
        rawBody,
        signatureHeader: sha1Sig,
        signingSecret,
        algorithm: "hmac-sha512" as unknown as "hmac-sha256",
      });

      expect(result).toBe(false);
    });

    it("should reject duplicate t= replay-smuggling headers and mismatched caller timestampMs", async () => {
      const { verifySignature, extractTimestampFromHeader } = await import(
        "../../../src/ingestion/signature.js"
      );

      const nowSec = Math.floor(Date.now() / 1000);
      const staleSec = nowSec - 3600;
      const staleSig = crypto
        .createHmac("sha256", signingSecret)
        .update(Buffer.concat([Buffer.from(`${staleSec}.`, "utf8"), rawBody]))
        .digest("hex");

      // Attempt to bypass replay window by prepending a fresh t= ahead of the stale signed t=
      const smuggledHeader = `t=${nowSec},t=${staleSec},v1=${staleSig}`;
      expect(extractTimestampFromHeader(smuggledHeader)).toBeUndefined();
      expect(
        verifySignature({
          rawBody,
          signatureHeader: smuggledHeader,
          signingSecret,
          algorithm: "hmac-sha256",
          timestampMs: nowSec * 1000,
          toleranceMs: 300_000,
        })
      ).toBe(false);

      // Even with a single stale t= in header, a forged fresh caller timestampMs must fail
      const staleHeader = `t=${staleSec},v1=${staleSig}`;
      expect(
        verifySignature({
          rawBody,
          signatureHeader: staleHeader,
          signingSecret,
          algorithm: "hmac-sha256",
          timestampMs: nowSec * 1000,
          toleranceMs: 300_000,
        })
      ).toBe(false);
    });
  });
});

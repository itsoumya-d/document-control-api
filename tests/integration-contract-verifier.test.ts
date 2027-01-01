import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  GOLDEN_INTEGRATION_CASES,
  evaluateIntegrationContractSuite,
  signWebhookPayload,
  verifyIntegrationContract,
  type IntegrationManifest,
} from "../src/integration-contract-verifier.js";
import { ValidationError } from "../src/service.js";

const SECRET = "test-webhook-signing-key";
const BASE_TS = 1_767_225_600; // 2026-01-01T00:00:00Z

const SAMPLE_MANIFEST: IntegrationManifest = {
  integrationId: "plant-alpha-zapier",
  platform: "zapier",
  maxSkewSeconds: 300,
  mappings: [
    { externalPath: "meta.doc_id", internalField: "documentCode", type: "string", required: true },
    { externalPath: "report.score", internalField: "severityScore", type: "number", required: true },
    { externalPath: "report.approved", internalField: "approved", type: "boolean", required: false },
    { externalPath: "meta.created_at", internalField: "observedDate", type: "iso_date", required: true },
  ],
};

describe("integration-contract-verifier", () => {
  it("maps nested webhook payload, verifies HMAC signature, and passes probe", async () => {
    const raw = JSON.stringify({ meta: { doc_id: "INS-401", created_at: "2026-12-28" }, report: { score: "82", approved: "true" } });
    const sig = signWebhookPayload(raw, BASE_TS, SECRET);
    const res = await verifyIntegrationContract({
      manifest: SAMPLE_MANIFEST,
      rawPayload: raw,
      signatureHeader: sig,
      timestampSeconds: BASE_TS,
      nowSeconds: BASE_TS + 30,
      signingSecret: SECRET,
      probe: async (mapped) => ({ ok: mapped.documentCode === "INS-401", statusCode: 200 }),
    });
    expect(res.ok).toBe(true);
    expect(res.code).toBe("VERIFIED");
    expect(res.mappedPayload).toEqual({ documentCode: "INS-401", severityScore: 82, approved: true, observedDate: "2026-12-28" });
    expect(res.receiptDigestSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects empty manifest mappings and blank payload with ValidationError", async () => {
    await expect(
      verifyIntegrationContract({ manifest: { ...SAMPLE_MANIFEST, mappings: [] }, rawPayload: "{}", signingSecret: SECRET, nowSeconds: BASE_TS })
    ).rejects.toThrow(ValidationError);

    const blank = await verifyIntegrationContract({ manifest: SAMPLE_MANIFEST, rawPayload: "   ", signingSecret: SECRET, nowSeconds: BASE_TS });
    expect(blank.ok).toBe(false);
    expect(blank.code).toBe("MALFORMED_PAYLOAD");
  });

  it("reports missing required fields, bad types, and invalid iso_date clearly", async () => {
    const raw = JSON.stringify({ meta: { created_at: "31/12/2026" }, report: { score: "not-a-number" } });
    const res = await verifyIntegrationContract({ manifest: SAMPLE_MANIFEST, rawPayload: raw, nowSeconds: BASE_TS });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("MAPPING_FAILED");
    expect(res.errors.some((e) => e.includes("documentCode"))).toBe(true);
    expect(res.errors.some((e) => e.includes("severityScore"))).toBe(true);
    expect(res.errors.some((e) => e.includes("observedDate"))).toBe(true);
  });

  it("enforces exact timestamp skew boundary (300s passes, 301s rejected)", async () => {
    const raw = JSON.stringify({ meta: { doc_id: "INS-9", created_at: "2026-12-28" }, report: { score: 50 } });
    const sig = signWebhookPayload(raw, BASE_TS, SECRET);
    const exact = await verifyIntegrationContract({
      manifest: SAMPLE_MANIFEST, rawPayload: raw, signatureHeader: sig,
      timestampSeconds: BASE_TS, nowSeconds: BASE_TS + 300, signingSecret: SECRET,
    });
    const over = await verifyIntegrationContract({
      manifest: SAMPLE_MANIFEST, rawPayload: raw, signatureHeader: sig,
      timestampSeconds: BASE_TS, nowSeconds: BASE_TS + 301, signingSecret: SECRET,
    });
    expect(exact.ok).toBe(true);
    expect(over.ok).toBe(false);
    expect(over.code).toBe("SIGNATURE_EXPIRED");
  });

  it("contains probe failures and timeouts with explicit diagnostic codes", async () => {
    const raw = JSON.stringify({ meta: { doc_id: "INS-10", created_at: "2026-12-28" }, report: { score: 12 } });
    const bad = await verifyIntegrationContract({
      manifest: SAMPLE_MANIFEST, rawPayload: raw, nowSeconds: BASE_TS,
      probe: async () => ({ ok: false, statusCode: 502, error: "upstream CRM rejected record" }),
    });
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe("BAD_RESPONSE");
    expect(bad.errors[0]).toContain("502");

    const timedOut = await verifyIntegrationContract({
      manifest: SAMPLE_MANIFEST, rawPayload: raw, nowSeconds: BASE_TS, probeTimeoutMs: 20,
      probe: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, statusCode: 200 }), 200)),
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.code).toBe("PROBE_TIMEOUT");
  });

  it("keeps receiptDigestSha256 key-order invariant and rejects 1-byte tampered payload", async () => {
    const a = JSON.stringify({ report: { score: 7, approved: true }, meta: { created_at: "2026-12-28", doc_id: "INV-1" } });
    const b = JSON.stringify({ meta: { doc_id: "INV-1", created_at: "2026-12-28" }, report: { approved: true, score: 7 } });
    const ra = await verifyIntegrationContract({ manifest: SAMPLE_MANIFEST, rawPayload: a, nowSeconds: BASE_TS });
    const rb = await verifyIntegrationContract({ manifest: SAMPLE_MANIFEST, rawPayload: b, nowSeconds: BASE_TS });
    expect(ra.receiptDigestSha256).toBe(rb.receiptDigestSha256);

    const validSig = createHmac("sha256", SECRET).update(`${BASE_TS}.${a}`).digest("hex");
    const tampered = await verifyIntegrationContract({
      manifest: SAMPLE_MANIFEST, rawPayload: a.replace("7", "8"),
      signatureHeader: `sha256=${validSig}`, timestampSeconds: BASE_TS,
      nowSeconds: BASE_TS, signingSecret: SECRET,
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.code).toBe("SIGNATURE_INVALID");
  });

  it("measures before vs after pass rate across the 10-case golden integration suite", async () => {
    const report = await evaluateIntegrationContractSuite(GOLDEN_INTEGRATION_CASES);
    expect(report.totalCases).toBe(10);
    expect(report.baselineMatched).toBeLessThan(report.verifiedMatched);
    expect(report.verifiedMatched).toBe(10);
  });
});

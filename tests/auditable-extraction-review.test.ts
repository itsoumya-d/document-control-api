import { describe, expect, it } from "vitest";
import {
  ExtractionAuditError,
  appendCorrectionRecord,
  evaluateExtractionAuditSuite,
  reviewExtractedDocument,
  verifyCorrectionChain,
  type AuditActor,
  type ExtractionProposal,
} from "../src/auditable-extraction-review.js";

const actor: AuditActor = { id: "staff-1", tenantId: "client-a", authorizedReviewer: true };
const sourceText = "Tax Invoice 1042: Subtotal NZD 200.00, GST NZD 30.00, Total NZD 230.00.";
const validProposal: ExtractionProposal = {
  extractionId: "ext-1042",
  tenantId: "client-a",
  documentId: "doc-1042",
  kind: "invoice",
  currency: "NZD",
  subtotalCents: 20_000,
  taxCents: 3_000,
  totalCents: 23_000,
  confidence: 0.97,
  estimatedCostMicros: 15_000,
  sourceExcerpt: "Subtotal NZD 200.00, GST NZD 30.00, Total NZD 230.00",
  model: "extract-v2",
};

describe("auditable-extraction-review", () => {
  it("auto-approves a balanced, cited, low-cost invoice inside policy bounds", async () => {
    const res = await reviewExtractedDocument(actor, sourceText, validProposal);
    expect(res.status).toBe("AUTO_APPROVED");
    expect(res.reasons).toEqual([]);
    expect(res.sourceVerified).toBe(true);
    expect(res.balanceDeltaCents).toBe(0);
    expect(res.auditDigest).toHaveLength(64);
  });

  it("rejects empty source text and missing proposal", async () => {
    await expect(reviewExtractedDocument(actor, "   ", validProposal)).rejects.toMatchObject({
      name: "ExtractionAuditError",
      code: "EMPTY_INPUT",
    });
    await expect(reviewExtractedDocument(actor, sourceText, null)).rejects.toBeInstanceOf(ExtractionAuditError);
  });

  it("rejects malformed floating-point cents and out-of-range confidence", async () => {
    await expect(
      reviewExtractedDocument(actor, sourceText, { ...validProposal, subtotalCents: 199.99 })
    ).rejects.toMatchObject({ code: "MALFORMED_INPUT" });
    await expect(
      reviewExtractedDocument(actor, sourceText, { ...validProposal, confidence: 1.2 })
    ).rejects.toMatchObject({ code: "MALFORMED_INPUT" });
  });

  it("routes a one-cent balance mismatch and regulated submissions to human review", async () => {
    const mismatch = await reviewExtractedDocument(actor, sourceText, { ...validProposal, totalCents: 23_001 });
    expect(mismatch.status).toBe("HUMAN_REVIEW");
    expect(mismatch.balanceDeltaCents).toBe(1);
    expect(mismatch.reasons).toContain("BALANCE_MISMATCH");

    const tax = await reviewExtractedDocument(actor, sourceText, { ...validProposal, kind: "tax" });
    expect(tax.status).toBe("HUMAN_REVIEW");
    expect(tax.reasons).toContain("REGULATED_SUBMISSION_REQUIRES_REVIEW");
  });

  it("falls back to manual review when extractor fails, or throws when fallback is disabled", async () => {
    const fallback = await reviewExtractedDocument(actor, sourceText, null, {
      extractor: async () => {
        throw new Error("upstream timeout");
      },
    });
    expect(fallback.status).toBe("HUMAN_REVIEW");
    expect(fallback.fallbackUsed).toBe(true);
    expect(fallback.reasons).toEqual(["EXTRACTOR_FALLBACK_REQUIRED"]);

    await expect(
      reviewExtractedDocument(actor, sourceText, null, {
        allowFallback: false,
        extractor: async () => {
          throw new Error("upstream timeout");
        },
      })
    ).rejects.toMatchObject({ code: "EXTRACTOR_FAILED" });
  });

  it("blocks cross-tenant access without leaking the source excerpt", async () => {
    const res = await reviewExtractedDocument({ ...actor, tenantId: "client-b" }, sourceText, validProposal);
    expect(res.status).toBe("BLOCKED");
    expect(res.reasons).toEqual(["CROSS_TENANT_DENIED"]);
    expect(res.redactedExcerpt).toBeNull();
  });

  it("maintains a tamper-evident correction log chain", () => {
    let chain = appendCorrectionRecord([], {
      extractionId: "ext-1042",
      tenantId: "client-a",
      reviewerId: "staff-1",
      field: "totalCents",
      previousValue: "23001",
      newValue: "23000",
      reason: "Matched GST rounding on source invoice",
      recordedAt: "2026-12-30T09:00:00Z",
    });
    chain = appendCorrectionRecord(chain, {
      extractionId: "ext-1042",
      tenantId: "client-a",
      reviewerId: "staff-2",
      field: "kind",
      previousValue: "invoice",
      newValue: "tax",
      reason: "Requires authorised sign-off",
      recordedAt: "2026-12-30T09:05:00Z",
    });
    expect(verifyCorrectionChain(chain)).toBe(true);
    const tampered = [{ ...chain[0], newValue: "100" }, chain[1]];
    expect(verifyCorrectionChain(tampered)).toBe(false);
  });

  it("passes the full 10-case benchmark suite over the auto-approve baseline", async () => {
    const report = await evaluateExtractionAuditSuite();
    expect(report).toEqual({ total: 10, naiveMatched: 1, guardedMatched: 10, passed: true });
  });
});

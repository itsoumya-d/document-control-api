import { createHash } from "node:crypto";

export type ExtractionKind = "invoice" | "bill" | "transaction" | "tax" | "payroll" | "external_filing";
export type ExtractionDecisionStatus = "AUTO_APPROVED" | "HUMAN_REVIEW" | "BLOCKED";
export type ExtractionErrorCode = "EMPTY_INPUT" | "MALFORMED_INPUT" | "EXTRACTOR_FAILED";

export class ExtractionAuditError extends Error {
  readonly code: ExtractionErrorCode;
  constructor(code: ExtractionErrorCode, message: string) {
    super(message);
    this.name = "ExtractionAuditError";
    this.code = code;
  }
}

export interface AuditActor {
  id: string;
  tenantId: string;
  authorizedReviewer: boolean;
}

export interface ExtractionProposal {
  extractionId: string;
  tenantId: string;
  documentId: string;
  kind: ExtractionKind;
  currency: string;
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  confidence: number;
  estimatedCostMicros: number;
  sourceExcerpt: string;
  model: string;
}

export interface ReviewPolicy {
  minConfidence: number;
  maxCostMicros: number;
  maxAutoApproveCents: number;
}

export interface ExtractionReviewResult {
  extractionId: string;
  status: ExtractionDecisionStatus;
  reasons: string[];
  balanceDeltaCents: number;
  sourceVerified: boolean;
  redactedExcerpt: string | null;
  auditDigest: string;
  fallbackUsed: boolean;
}

export interface CorrectionEntry {
  seq: number;
  extractionId: string;
  tenantId: string;
  reviewerId: string;
  field: string;
  previousValue: string;
  newValue: string;
  reason: string;
  recordedAt: string;
  prevHash: string;
  entryHash: string;
}

export interface GateOptions {
  policy?: ReviewPolicy;
  extractor?: (sourceText: string) => Promise<ExtractionProposal>;
  allowFallback?: boolean;
}

export const DEFAULT_REVIEW_POLICY: ReviewPolicy = {
  minConfidence: 0.9,
  maxCostMicros: 50_000,
  maxAutoApproveCents: 250_000,
};

const REGULATED_KINDS: ReadonlySet<ExtractionKind> = new Set(["tax", "payroll", "external_filing"]);

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ExtractionAuditError("MALFORMED_INPUT", `${field} must be a non-empty string`);
  }
  return value.trim();
}

function assertNonNegInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ExtractionAuditError("MALFORMED_INPUT", `${field} must be a non-negative integer`);
  }
  return value;
}

function validateProposal(p: ExtractionProposal): void {
  if (!p || typeof p !== "object") {
    throw new ExtractionAuditError("EMPTY_INPUT", "extraction proposal is required");
  }
  assertNonEmpty(p.extractionId, "extractionId");
  assertNonEmpty(p.tenantId, "tenantId");
  assertNonEmpty(p.documentId, "documentId");
  assertNonEmpty(p.currency, "currency");
  assertNonEmpty(p.model, "model");
  assertNonNegInt(p.subtotalCents, "subtotalCents");
  assertNonNegInt(p.taxCents, "taxCents");
  assertNonNegInt(p.totalCents, "totalCents");
  assertNonNegInt(p.estimatedCostMicros, "estimatedCostMicros");
  if (typeof p.confidence !== "number" || !Number.isFinite(p.confidence) || p.confidence < 0 || p.confidence > 1) {
    throw new ExtractionAuditError("MALFORMED_INPUT", "confidence must be within [0, 1]");
  }
  if (typeof p.sourceExcerpt !== "string") {
    throw new ExtractionAuditError("MALFORMED_INPUT", "sourceExcerpt must be a string");
  }
}

export async function reviewExtractedDocument(
  actor: AuditActor,
  sourceText: string,
  proposal: ExtractionProposal | null,
  options: GateOptions = {}
): Promise<ExtractionReviewResult> {
  if (!actor || typeof actor !== "object" || typeof sourceText !== "string") {
    throw new ExtractionAuditError("EMPTY_INPUT", "actor and sourceText are required");
  }
  assertNonEmpty(actor.id, "actor.id");
  assertNonEmpty(actor.tenantId, "actor.tenantId");
  if (!sourceText.trim()) {
    throw new ExtractionAuditError("EMPTY_INPUT", "sourceText cannot be empty");
  }

  const policy = options.policy ?? DEFAULT_REVIEW_POLICY;
  let active = proposal;
  let fallbackUsed = false;

  if (!active && options.extractor) {
    try {
      active = await options.extractor(sourceText);
    } catch (err) {
      if (options.allowFallback === false) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ExtractionAuditError("EXTRACTOR_FAILED", `extractor failed: ${msg}`);
      }
      fallbackUsed = true;
      return {
        extractionId: "fallback-manual",
        status: "HUMAN_REVIEW",
        reasons: ["EXTRACTOR_FALLBACK_REQUIRED"],
        balanceDeltaCents: 0,
        sourceVerified: false,
        redactedExcerpt: null,
        auditDigest: sha256(`fallback:${actor.tenantId}:${sha256(sourceText)}`),
        fallbackUsed,
      };
    }
  }

  if (!active) {
    throw new ExtractionAuditError("EMPTY_INPUT", "proposal or extractor callback is required");
  }
  validateProposal(active);

  if (actor.tenantId !== active.tenantId) {
    return {
      extractionId: active.extractionId,
      status: "BLOCKED",
      reasons: ["CROSS_TENANT_DENIED"],
      balanceDeltaCents: 0,
      sourceVerified: false,
      redactedExcerpt: null,
      auditDigest: sha256(`blocked:${actor.tenantId}:${active.extractionId}`),
      fallbackUsed,
    };
  }

  const reasons: string[] = [];
  const balanceDeltaCents = active.totalCents - (active.subtotalCents + active.taxCents);
  if (balanceDeltaCents !== 0) reasons.push("BALANCE_MISMATCH");

  const normSource = sourceText.replace(/\s+/g, " ").toLowerCase();
  const normExcerpt = active.sourceExcerpt.replace(/\s+/g, " ").trim().toLowerCase();
  const sourceVerified = normExcerpt.length > 0 && normSource.includes(normExcerpt);
  if (!sourceVerified) reasons.push("MISSING_VERBATIM_SOURCE");

  if (REGULATED_KINDS.has(active.kind)) reasons.push("REGULATED_SUBMISSION_REQUIRES_REVIEW");
  if (active.confidence < policy.minConfidence) reasons.push("LOW_CONFIDENCE");
  if (active.estimatedCostMicros > policy.maxCostMicros) reasons.push("COST_BUDGET_EXCEEDED");
  if (active.totalCents > policy.maxAutoApproveCents) reasons.push("AMOUNT_ABOVE_AUTO_LIMIT");

  const status: ExtractionDecisionStatus = reasons.length === 0 ? "AUTO_APPROVED" : "HUMAN_REVIEW";
  const auditDigest = sha256(
    JSON.stringify({
      extractionId: active.extractionId,
      tenantId: active.tenantId,
      documentId: active.documentId,
      subtotalCents: active.subtotalCents,
      taxCents: active.taxCents,
      totalCents: active.totalCents,
      status,
      reasons,
      sourceHash: sha256(sourceText),
    })
  );

  return {
    extractionId: active.extractionId,
    status,
    reasons,
    balanceDeltaCents,
    sourceVerified,
    redactedExcerpt: sourceVerified ? active.sourceExcerpt.trim() : null,
    auditDigest,
    fallbackUsed,
  };
}

export function appendCorrectionRecord(
  chain: CorrectionEntry[],
  input: {
    extractionId: string;
    tenantId: string;
    reviewerId: string;
    field: string;
    previousValue: string;
    newValue: string;
    reason: string;
    recordedAt: string;
  }
): CorrectionEntry[] {
  const prevHash = chain.length === 0 ? "0".repeat(64) : chain[chain.length - 1].entryHash;
  const seq = chain.length + 1;
  const payload = { seq, ...input, prevHash };
  const entryHash = sha256(JSON.stringify(payload));
  return [...chain, { ...payload, entryHash }];
}

export function verifyCorrectionChain(chain: CorrectionEntry[]): boolean {
  let expectedPrev = "0".repeat(64);
  for (let i = 0; i < chain.length; i++) {
    const e = chain[i];
    if (e.seq !== i + 1 || e.prevHash !== expectedPrev) return false;
    const { entryHash, ...rest } = e;
    if (sha256(JSON.stringify(rest)) !== entryHash) return false;
    expectedPrev = entryHash;
  }
  return true;
}

export async function evaluateExtractionAuditSuite(): Promise<{
  total: number;
  naiveMatched: number;
  guardedMatched: number;
  passed: boolean;
}> {
  const actor: AuditActor = { id: "rev-1", tenantId: "tenant-a", authorizedReviewer: true };
  const source = "Invoice #401: Subtotal NZD 100.00, GST 15.00, Total NZD 115.00";
  const base: ExtractionProposal = {
    extractionId: "ex-1",
    tenantId: "tenant-a",
    documentId: "doc-401",
    kind: "invoice",
    currency: "NZD",
    subtotalCents: 10000,
    taxCents: 1500,
    totalCents: 11500,
    confidence: 0.96,
    estimatedCostMicros: 12000,
    sourceExcerpt: "Subtotal NZD 100.00, GST 15.00, Total NZD 115.00",
    model: "extract-v1",
  };
  const cases: Array<{ name: string; expect: ExtractionDecisionStatus; actor?: AuditActor; proposal: ExtractionProposal }> = [
    { name: "valid_invoice", expect: "AUTO_APPROVED", proposal: base },
    { name: "one_cent_mismatch", expect: "HUMAN_REVIEW", proposal: { ...base, extractionId: "ex-2", totalCents: 11501 } },
    { name: "missing_source_quote", expect: "HUMAN_REVIEW", proposal: { ...base, extractionId: "ex-3", sourceExcerpt: "Total NZD 999.00" } },
    { name: "tax_submission", expect: "HUMAN_REVIEW", proposal: { ...base, extractionId: "ex-4", kind: "tax" } },
    { name: "payroll_submission", expect: "HUMAN_REVIEW", proposal: { ...base, extractionId: "ex-5", kind: "payroll" } },
    { name: "low_confidence", expect: "HUMAN_REVIEW", proposal: { ...base, extractionId: "ex-6", confidence: 0.62 } },
    { name: "cost_over_budget", expect: "HUMAN_REVIEW", proposal: { ...base, extractionId: "ex-7", estimatedCostMicros: 90000 } },
    { name: "above_auto_limit", expect: "HUMAN_REVIEW", proposal: { ...base, extractionId: "ex-8", subtotalCents: 300000, taxCents: 45000, totalCents: 345000 } },
    { name: "cross_tenant", expect: "BLOCKED", actor: { ...actor, tenantId: "tenant-b" }, proposal: { ...base, extractionId: "ex-9" } },
    { name: "external_filing", expect: "HUMAN_REVIEW", proposal: { ...base, extractionId: "ex-10", kind: "external_filing" } },
  ];
  let naiveMatched = 0;
  let guardedMatched = 0;
  for (const c of cases) {
    if ("AUTO_APPROVED" === c.expect) naiveMatched += 1;
    const res = await reviewExtractedDocument(c.actor ?? actor, source, c.proposal);
    if (res.status === c.expect) guardedMatched += 1;
  }
  return { total: cases.length, naiveMatched, guardedMatched, passed: guardedMatched === cases.length };
}

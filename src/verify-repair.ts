import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export class VerifyRepairValidationError extends Error {}
export class VerifyRepairConfigError extends Error {}

export interface RubricCheckConfig { id: string; weight: number; threshold: number; mechanical: boolean; description: string; }
export interface RubricConfig { threshold: number; max_rounds: number; checks: RubricCheckConfig[]; }
export interface DocumentControlOutput {
  document_number?: string; title?: string; status?: string; current_version?: number;
  retention_until?: string; retention_years?: number; content?: string; content_sha256?: string; checked_out_by?: string | null;
}
export interface CheckOutcome { id: string; passed: boolean; score: number; maxScore: number; mechanical: boolean; faults: string[]; }
export interface VerificationResult { score: number; threshold: number; passed: boolean; checks: CheckOutcome[]; mechanicalTargets: string[]; humanFaults: string[]; }
export interface RepairLedgerEntry {
  round: number; timestamp: string; document_number: string; score_before: number; score_after: number;
  applied_fixes: string[]; unrepairable_faults: string[]; passed: boolean;
}
export interface RepairLoopResult {
  repaired: DocumentControlOutput; initialVerification: VerificationResult; finalVerification: VerificationResult;
  roundsUsed: number; needsHumanReview: boolean; humanFaults: string[]; ledger: RepairLedgerEntry[]; ledgerLines: string[];
}

const VALID_STATUSES = new Set(["draft", "checked_in", "checked_out", "archived"]);
const DOC_NUM_RE = /^[A-Z0-9][A-Z0-9._-]{1,63}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const sha256Hex = (v: string): string => createHash("sha256").update(v).digest("hex");

function normalizeDateCandidate(raw: string): string | null {
  const m = raw.trim().match(/^(\d{4})[/-](\d{2})[/-](\d{2})$/);
  if (!m) return null;
  return `${Math.min(2100, Math.max(2000, Number(m[1])))}-${m[2]}-${m[3]}`;
}

export function loadRubric(rubricPath?: string): RubricConfig {
  const target = rubricPath ?? new URL("../rubric.json", import.meta.url);
  if (typeof target === "string" && !existsSync(target)) throw new VerifyRepairConfigError(`rubric file not found: ${target}`);
  let raw: string;
  try { raw = readFileSync(target, "utf8"); }
  catch (err) { throw new VerifyRepairConfigError(`failed to read rubric file: ${(err as Error).message}`); }
  const parsed = JSON.parse(raw) as RubricConfig;
  if (!Array.isArray(parsed.checks) || parsed.checks.length === 0) throw new VerifyRepairConfigError("rubric checks empty");
  const totalWeight = parsed.checks.reduce((acc, c) => acc + c.weight, 0);
  if (totalWeight !== 100) throw new VerifyRepairConfigError(`rubric check weights must sum to 100, got ${totalWeight}`);
  return parsed;
}

export function verifyDocument(record: DocumentControlOutput, rubric = loadRubric()): VerificationResult {
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new VerifyRepairValidationError("record must be a JSON object");
  const byId = new Map(rubric.checks.map((c) => [c.id, c]));
  const checks: CheckOutcome[] = [];
  const mechanicalTargets: string[] = [];
  const humanFaults: string[] = [];
  const rec = (id: string, passed: boolean, maxScore: number, mechanical: boolean, faults: string[] = []) =>
    checks.push({ id, passed, score: passed ? maxScore : 0, maxScore, mechanical, faults });

  const docNum = typeof record.document_number === "string" ? record.document_number : "";
  const docW = byId.get("valid_document_number")?.weight ?? 20;
  if (DOC_NUM_RE.test(docNum)) rec("valid_document_number", true, docW, true);
  else if (docNum.trim() && DOC_NUM_RE.test(docNum.trim().replace(/\s+/g, "-").toUpperCase())) {
    mechanicalTargets.push("document_number");
    rec("valid_document_number", false, docW, true, ["document_number requires normalization"]);
  } else {
    humanFaults.push("missing_or_empty_document_number");
    rec("valid_document_number", false, docW, false, ["document_number missing (non-mechanical)"]);
  }

  const rawStatus = typeof record.status === "string" ? record.status : "";
  const normStatus = rawStatus.trim().toLowerCase();
  const statusW = byId.get("valid_status_and_lock")?.weight ?? 20;
  const lockOk = normStatus !== "checked_out" || Boolean(record.checked_out_by?.trim());
  if (VALID_STATUSES.has(rawStatus) && lockOk) rec("valid_status_and_lock", true, statusW, true);
  else if (VALID_STATUSES.has(normStatus) && lockOk) {
    mechanicalTargets.push("status");
    rec("valid_status_and_lock", false, statusW, true, ["status requires normalization"]);
  } else {
    if (!VALID_STATUSES.has(normStatus)) humanFaults.push(`unknown_semantic_status:${rawStatus || "<empty>"}`);
    if (!lockOk) humanFaults.push("missing_checked_out_by_actor");
    rec("valid_status_and_lock", false, statusW, false, ["status or lock owner requires human review"]);
  }

  const verW = byId.get("valid_version_bounds")?.weight ?? 15;
  const ver = record.current_version;
  if (typeof ver === "number" && Number.isInteger(ver) && ver >= 1) rec("valid_version_bounds", true, verW, true);
  else if (typeof ver === "number" && Number.isFinite(ver)) {
    mechanicalTargets.push("current_version");
    rec("valid_version_bounds", false, verW, true, ["current_version out of bounds"]);
  } else {
    humanFaults.push("missing_or_non_numeric_version");
    rec("valid_version_bounds", false, verW, false, ["current_version non-numeric"]);
  }

  const retW = byId.get("valid_retention_date")?.weight ?? 20;
  const ret = typeof record.retention_until === "string" ? record.retention_until : "";
  const dm = ret.match(ISO_DATE_RE);
  if (dm && Number(dm[1]) >= 2000 && Number(dm[1]) <= 2100) rec("valid_retention_date", true, retW, true);
  else if (normalizeDateCandidate(ret) !== null || (!ret.trim() && Number.isInteger(record.retention_years) && (record.retention_years ?? 0) > 0)) {
    mechanicalTargets.push("retention_until");
    rec("valid_retention_date", false, retW, true, ["retention_until repairable"]);
  } else {
    humanFaults.push("missing_retention_until_without_retention_years");
    rec("valid_retention_date", false, retW, false, ["retention_until missing without retention_years"]);
  }

  const intW = byId.get("valid_content_integrity")?.weight ?? 25;
  const titleOk = typeof record.title === "string" && record.title.trim().length > 0;
  const sha = typeof record.content_sha256 === "string" ? record.content_sha256 : "";
  const hasContent = typeof record.content === "string" && record.content.length > 0;
  const shaOk = SHA256_RE.test(sha) && (!hasContent || sha === sha256Hex(record.content!));
  if (titleOk && shaOk) rec("valid_content_integrity", true, intW, true);
  else if (!titleOk) {
    humanFaults.push("missing_semantic_title");
    rec("valid_content_integrity", false, intW, false, ["title missing (cannot guess)"]);
  } else if (hasContent) {
    mechanicalTargets.push("content_sha256");
    rec("valid_content_integrity", false, intW, true, ["content_sha256 recomputable"]);
  } else if (SHA256_RE.test(sha.trim().toLowerCase())) {
    mechanicalTargets.push("content_sha256_case");
    rec("valid_content_integrity", false, intW, true, ["content_sha256 case repairable"]);
  } else {
    humanFaults.push("missing_content_and_invalid_sha256");
    rec("valid_content_integrity", false, intW, false, ["missing content and invalid content_sha256"]);
  }

  const score = checks.reduce((sum, c) => sum + c.score, 0);
  return { score, threshold: rubric.threshold, passed: score >= rubric.threshold, checks, mechanicalTargets, humanFaults };
}

export function repairDocumentOnce(record: DocumentControlOutput, verification: VerificationResult): { repaired: DocumentControlOutput; appliedFixes: string[] } {
  const repaired: DocumentControlOutput = { ...record };
  const appliedFixes: string[] = [];
  for (const target of verification.mechanicalTargets) {
    if (target === "document_number" && typeof repaired.document_number === "string") {
      repaired.document_number = repaired.document_number.trim().replace(/\s+/g, "-").toUpperCase();
      appliedFixes.push("normalized document_number");
    } else if (target === "status" && typeof repaired.status === "string") {
      repaired.status = repaired.status.trim().toLowerCase();
      appliedFixes.push("normalized status");
    } else if (target === "current_version" && typeof repaired.current_version === "number") {
      repaired.current_version = Math.max(1, Math.trunc(repaired.current_version));
      appliedFixes.push("clamped current_version >= 1");
    } else if (target === "retention_until") {
      const candidate = typeof repaired.retention_until === "string" ? normalizeDateCandidate(repaired.retention_until) : null;
      if (candidate) { repaired.retention_until = candidate; appliedFixes.push("normalized retention_until"); }
      else if (Number.isInteger(repaired.retention_years) && (repaired.retention_years ?? 0) > 0) {
        repaired.retention_until = `${new Date().getFullYear() + repaired.retention_years!}-12-31`;
        appliedFixes.push("derived retention_until from retention_years");
      }
    } else if (target === "content_sha256" && typeof repaired.content === "string" && repaired.content.length > 0) {
      repaired.content_sha256 = sha256Hex(repaired.content);
      appliedFixes.push("recomputed content_sha256");
    } else if (target === "content_sha256_case" && typeof repaired.content_sha256 === "string") {
      repaired.content_sha256 = repaired.content_sha256.trim().toLowerCase();
      appliedFixes.push("normalized content_sha256 hex case");
    }
  }
  return { repaired, appliedFixes };
}

export function runVerifyRepairLoop(record: DocumentControlOutput, options: { rubricPath?: string; ledgerPath?: string; maxRounds?: number } = {}): RepairLoopResult {
  const rubric = loadRubric(options.rubricPath);
  const maxRounds = Math.min(3, Math.max(1, options.maxRounds ?? rubric.max_rounds ?? 3));
  const initialVerification = verifyDocument(record, rubric);
  let current: DocumentControlOutput = { ...record };
  let latest = initialVerification;
  const ledger: RepairLedgerEntry[] = [];
  const ledgerLines: string[] = [];

  for (let round = 1; round <= maxRounds; round++) {
    const scoreBefore = latest.score;
    const { repaired, appliedFixes } = latest.mechanicalTargets.length > 0 ? repairDocumentOnce(current, latest) : { repaired: current, appliedFixes: [] };
    current = repaired;
    latest = verifyDocument(current, rubric);
    const entry: RepairLedgerEntry = { round, timestamp: new Date().toISOString(), document_number: String(current.document_number ?? ""), score_before: scoreBefore, score_after: latest.score, applied_fixes: appliedFixes, unrepairable_faults: latest.humanFaults, passed: latest.passed };
    const line = JSON.stringify(entry);
    ledger.push(entry);
    ledgerLines.push(line);
    if (options.ledgerPath) appendFileSync(options.ledgerPath, `${line}\n`, "utf8");
    if (latest.passed || appliedFixes.length === 0) break;
  }
  return { repaired: current, initialVerification, finalVerification: latest, roundsUsed: ledger.length, needsHumanReview: latest.humanFaults.length > 0, humanFaults: latest.humanFaults, ledger, ledgerLines };
}

export function evaluateVerifyRepairFixture(fixturePath?: string) {
  const target = fixturePath ?? new URL("../data/verify_eval_cases.json", import.meta.url);
  const cases = JSON.parse(readFileSync(target, "utf8")) as Array<{ caseId: string; expectPassed: boolean; expectNeedsHuman: boolean; record: DocumentControlOutput }>;
  let rawPassing = 0;
  let expectedMatched = 0;
  for (const c of cases) {
    const res = runVerifyRepairLoop(c.record);
    if (res.initialVerification.passed) rawPassing++;
    if (res.finalVerification.passed === c.expectPassed && res.needsHumanReview === c.expectNeedsHuman) expectedMatched++;
  }
  return { total: cases.length, rawPassing, expectedMatched, rawRate: Number((rawPassing / cases.length).toFixed(4)), postLoopRate: Number((expectedMatched / cases.length).toFixed(4)) };
}

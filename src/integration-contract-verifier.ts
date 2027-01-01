import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ValidationError } from "./service.js";

export type IntegrationPlatform = "zapier" | "make" | "rest_api" | "webhook";
export type FieldType = "string" | "number" | "boolean" | "iso_date";
export type VerificationCode =
  | "VERIFIED"
  | "MALFORMED_PAYLOAD"
  | "SIGNATURE_INVALID"
  | "SIGNATURE_EXPIRED"
  | "MAPPING_FAILED"
  | "BAD_RESPONSE"
  | "PROBE_TIMEOUT";

export interface FieldMappingRule {
  externalPath: string;
  internalField: string;
  type: FieldType;
  required: boolean;
}

export interface IntegrationManifest {
  integrationId: string;
  platform: IntegrationPlatform;
  maxSkewSeconds?: number;
  mappings: FieldMappingRule[];
}

export interface ProbeResponse {
  ok: boolean;
  statusCode?: number;
  error?: string;
}

export type IntegrationProbe = (mappedPayload: Readonly<Record<string, unknown>>) => Promise<ProbeResponse>;

export interface VerifyIntegrationInput {
  manifest: IntegrationManifest;
  rawPayload: string;
  signatureHeader?: string;
  timestampSeconds?: number;
  nowSeconds?: number;
  signingSecret?: string;
  probe?: IntegrationProbe;
  probeTimeoutMs?: number;
}

export interface VerifyIntegrationResult {
  ok: boolean;
  code: VerificationCode;
  integrationId: string;
  platform: IntegrationPlatform;
  mappedPayload: Record<string, unknown>;
  errors: string[];
  receiptDigestSha256: string;
}

export interface IntegrationEvalCase {
  caseId: string;
  rawPayload: string;
  tamperedSignature?: boolean;
  expiredTimestamp?: boolean;
  expectedOk: boolean;
  expectedCode: VerificationCode;
  probe?: IntegrationProbe;
}

export interface IntegrationEvalReport {
  totalCases: number;
  baselineMatched: number;
  verifiedMatched: number;
  baselineRate: number;
  verifiedRate: number;
}

const VALID_PLATFORMS = new Set<IntegrationPlatform>(["zapier", "make", "rest_api", "webhook"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Produce a deterministic HMAC-SHA256 webhook signature header (`sha256=<hex>`). */
export function signWebhookPayload(rawPayload: string, timestampSeconds: number, secret: string): string {
  const mac = createHmac("sha256", secret).update(`${timestampSeconds}.${rawPayload}`).digest("hex");
  return `sha256=${mac}`;
}

function validateManifest(manifest: IntegrationManifest): void {
  if (!manifest || typeof manifest !== "object") throw new ValidationError("manifest must be an object");
  if (!manifest.integrationId?.trim()) throw new ValidationError("integrationId must be non-empty");
  if (!VALID_PLATFORMS.has(manifest.platform)) throw new ValidationError(`unsupported platform: ${String(manifest.platform)}`);
  if (!Array.isArray(manifest.mappings) || manifest.mappings.length === 0 || manifest.mappings.length > 25) {
    throw new ValidationError("mappings must contain between 1 and 25 rules");
  }
  const seen = new Set<string>();
  for (const rule of manifest.mappings) {
    if (!rule.externalPath?.trim() || !rule.internalField?.trim()) {
      throw new ValidationError("each mapping rule requires externalPath and internalField");
    }
    if (seen.has(rule.internalField)) throw new ValidationError(`duplicate internalField: ${rule.internalField}`);
    seen.add(rule.internalField);
  }
}

function readPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((cur, seg) => (cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as Record<string, unknown>)[seg] : undefined), obj);
}

function coerceField(value: unknown, type: FieldType): { ok: true; value: unknown } | { ok: false; error: string } {
  if (type === "string") {
    return typeof value === "string" && value.trim().length > 0 ? { ok: true, value: value.trim() } : { ok: false, error: "expected non-empty string" };
  }
  if (type === "number") {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, error: "expected finite number" };
  }
  if (type === "boolean") {
    if (typeof value === "boolean") return { ok: true, value };
    if (value === "true" || value === "false") return { ok: true, value: value === "true" };
    return { ok: false, error: "expected boolean" };
  }
  if (typeof value === "string" && ISO_DATE_RE.test(value.trim()) && !Number.isNaN(Date.parse(value.trim()))) {
    return { ok: true, value: value.trim() };
  }
  return { ok: false, error: "expected YYYY-MM-DD iso_date" };
}

function stableDigest(integrationId: string, code: VerificationCode, mapped: Record<string, unknown>): string {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(mapped).sort()) ordered[key] = mapped[key];
  return createHash("sha256").update(JSON.stringify({ integrationId, code, mapped: ordered })).digest("hex");
}

function makeResult(manifest: IntegrationManifest, ok: boolean, code: VerificationCode, mapped: Record<string, unknown>, errors: string[]): VerifyIntegrationResult {
  return { ok, code, integrationId: manifest.integrationId, platform: manifest.platform, mappedPayload: mapped, errors, receiptDigestSha256: stableDigest(manifest.integrationId, code, mapped) };
}

function checkSignature(input: VerifyIntegrationInput): VerificationCode | null {
  if (!input.signatureHeader) return null;
  if (!input.signingSecret || input.timestampSeconds === undefined) return "SIGNATURE_INVALID";
  const maxSkew = input.manifest.maxSkewSeconds ?? 300;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - input.timestampSeconds) > maxSkew) return "SIGNATURE_EXPIRED";

  const expected = signWebhookPayload(input.rawPayload, input.timestampSeconds, input.signingSecret);
  const a = Buffer.from(input.signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b) ? null : "SIGNATURE_INVALID";
}

async function runProbeWithTimeout(probe: IntegrationProbe, mapped: Record<string, unknown>, timeoutMs: number): Promise<ProbeResponse | "TIMEOUT"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe(mapped),
      new Promise<"TIMEOUT">((resolve) => { timer = setTimeout(() => resolve("TIMEOUT"), timeoutMs); }),
    ]);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Validate an external connector payload against a declarative manifest, optional HMAC signature, and delivery probe. */
export async function verifyIntegrationContract(input: VerifyIntegrationInput): Promise<VerifyIntegrationResult> {
  validateManifest(input.manifest);
  let parsed: unknown;
  try {
    parsed = typeof input.rawPayload === "string" && input.rawPayload.trim() ? JSON.parse(input.rawPayload) : undefined;
  } catch {
    return makeResult(input.manifest, false, "MALFORMED_PAYLOAD", {}, ["rawPayload is not valid JSON"]);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return makeResult(input.manifest, false, "MALFORMED_PAYLOAD", {}, ["rawPayload must be a JSON object"]);
  }

  const sigError = checkSignature(input);
  if (sigError) return makeResult(input.manifest, false, sigError, {}, [`webhook verification failed: ${sigError}`]);

  const mapped: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const rule of input.manifest.mappings) {
    const rawVal = readPath(parsed as Record<string, unknown>, rule.externalPath);
    if (rawVal === undefined || rawVal === null) {
      if (rule.required) errors.push(`missing required field ${rule.internalField} (${rule.externalPath})`);
      continue;
    }
    const coerced = coerceField(rawVal, rule.type);
    if (coerced.ok) mapped[rule.internalField] = coerced.value;
    else errors.push(`invalid ${rule.internalField}: ${coerced.error}`);
  }
  if (errors.length > 0) return makeResult(input.manifest, false, "MAPPING_FAILED", mapped, errors);

  if (input.probe) {
    const probeRes = await runProbeWithTimeout(input.probe, mapped, input.probeTimeoutMs ?? 5000);
    if (probeRes === "TIMEOUT") return makeResult(input.manifest, false, "PROBE_TIMEOUT", mapped, [`probe timed out after ${input.probeTimeoutMs ?? 5000}ms`]);
    if (!probeRes.ok) {
      return makeResult(input.manifest, false, "BAD_RESPONSE", mapped, [`probe failed${probeRes.statusCode ? ` (${probeRes.statusCode})` : ""}: ${probeRes.error ?? "rejected"}`]);
    }
  }
  return makeResult(input.manifest, true, "VERIFIED", mapped, []);
}

const EVAL_MANIFEST: IntegrationManifest = {
  integrationId: "field-eval-webhook",
  platform: "webhook",
  maxSkewSeconds: 300,
  mappings: [
    { externalPath: "meta.doc_id", internalField: "documentCode", type: "string", required: true },
    { externalPath: "report.score", internalField: "severityScore", type: "number", required: true },
    { externalPath: "meta.created_at", internalField: "observedDate", type: "iso_date", required: true },
  ],
};
const EVAL_SECRET = "eval-signing-key";
const EVAL_TS = 1_767_225_600;
const GOOD_PAYLOAD = JSON.stringify({ meta: { doc_id: "INS-1", created_at: "2026-12-28" }, report: { score: 88 } });

export const GOLDEN_INTEGRATION_CASES: IntegrationEvalCase[] = [
  { caseId: "ok-1", rawPayload: GOOD_PAYLOAD, expectedOk: true, expectedCode: "VERIFIED" },
  { caseId: "ok-2", rawPayload: JSON.stringify({ meta: { doc_id: "INS-2", created_at: "2026-12-29" }, report: { score: "42" } }), expectedOk: true, expectedCode: "VERIFIED" },
  { caseId: "bad-json", rawPayload: "{broken", expectedOk: false, expectedCode: "MALFORMED_PAYLOAD" },
  { caseId: "empty-body", rawPayload: "", expectedOk: false, expectedCode: "MALFORMED_PAYLOAD" },
  { caseId: "missing-doc", rawPayload: JSON.stringify({ meta: { created_at: "2026-12-28" }, report: { score: 10 } }), expectedOk: false, expectedCode: "MAPPING_FAILED" },
  { caseId: "bad-score", rawPayload: JSON.stringify({ meta: { doc_id: "INS-3", created_at: "2026-12-28" }, report: { score: "NaN" } }), expectedOk: false, expectedCode: "MAPPING_FAILED" },
  { caseId: "bad-date", rawPayload: JSON.stringify({ meta: { doc_id: "INS-4", created_at: "28-12-2026" }, report: { score: 10 } }), expectedOk: false, expectedCode: "MAPPING_FAILED" },
  { caseId: "tampered-sig", rawPayload: GOOD_PAYLOAD, tamperedSignature: true, expectedOk: false, expectedCode: "SIGNATURE_INVALID" },
  { caseId: "expired-ts", rawPayload: GOOD_PAYLOAD, expiredTimestamp: true, expectedOk: false, expectedCode: "SIGNATURE_EXPIRED" },
  { caseId: "probe-502", rawPayload: GOOD_PAYLOAD, probe: async () => ({ ok: false, statusCode: 502, error: "bad gateway" }), expectedOk: false, expectedCode: "BAD_RESPONSE" },
];

/** Benchmark unvalidated passthrough baseline vs verifyIntegrationContract on golden cases. */
export async function evaluateIntegrationContractSuite(cases: IntegrationEvalCase[]): Promise<IntegrationEvalReport> {
  if (!Array.isArray(cases) || cases.length === 0) throw new ValidationError("cases must be non-empty");
  let baselineMatched = 0;
  let verifiedMatched = 0;
  for (const c of cases) {
    if (c.expectedOk) baselineMatched += 1; // unvalidated passthrough accepts every payload
    const sig = c.tamperedSignature ? "sha256=" + "0".repeat(64) : signWebhookPayload(c.rawPayload, EVAL_TS, EVAL_SECRET);
    const res = await verifyIntegrationContract({
      manifest: EVAL_MANIFEST,
      rawPayload: c.rawPayload,
      signatureHeader: sig,
      timestampSeconds: EVAL_TS,
      nowSeconds: c.expiredTimestamp ? EVAL_TS + 301 : EVAL_TS + 10,
      signingSecret: EVAL_SECRET,
      probe: c.probe,
    });
    if (res.ok === c.expectedOk && res.code === c.expectedCode) verifiedMatched += 1;
  }
  const n = cases.length;
  return { totalCases: n, baselineMatched, verifiedMatched, baselineRate: Number((baselineMatched / n).toFixed(4)), verifiedRate: Number((verifiedMatched / n).toFixed(4)) };
}

import { createHash } from "node:crypto";
import { ValidationError } from "./service.js";

export class OncallTraceError extends Error {}

export type IntegrationSystem = "CRM" | "SSO" | "EMAIL_PIPELINE" | "DOCUMENT_STORE" | "CORE_LEDGER";
export type SeverityTier = "P1" | "P2" | "P3" | "P4";
export type EscalationDecision = "LOCAL_CONFIG_FIX" | "L2_RETRY" | "L3_CORE_ESCALATE";

export interface IncidentTraceInput {
  traceId: string;
  market: string;
  system: IntegrationSystem;
  severity: SeverityTier;
  httpStatus: number;
  elapsedMinutes: number;
  logs: string[];
  configOverrideKeys?: string[];
}

export interface RunbookRule {
  ruleId: string;
  system: IntegrationSystem;
  matchPattern: string;
  action: EscalationDecision;
  remediation: string;
}

export interface EscalationPacket {
  traceId: string;
  market: string;
  system: IntegrationSystem;
  severity: SeverityTier;
  decision: EscalationDecision;
  matchedRuleId: string | null;
  slaLimitMinutes: number;
  slaBreached: boolean;
  remediation: string;
  sanitizedLogs: string[];
  handoffDigestSha256: string;
}

export interface OncallEvalCase {
  caseId: string;
  trace: IncidentTraceInput;
  expectedDecision: EscalationDecision;
  expectedSlaBreached: boolean;
}

export interface OncallEvalReport {
  totalCases: number;
  baselinePassed: number;
  triagePassed: number;
  baselineRate: number;
  triageRate: number;
}

export const SLA_BUDGET_MINUTES: Record<SeverityTier, number> = { P1: 15, P2: 60, P3: 240, P4: 1440 };

export const DEFAULT_RUNBOOK_RULES: readonly RunbookRule[] = [
  { ruleId: "RB-SSO-401", system: "SSO", matchPattern: "saml_expired|invalid_assertion|jwks_timeout", action: "LOCAL_CONFIG_FIX", remediation: "Refresh IdP JWKS metadata and verify SSO assertion clock skew." },
  { ruleId: "RB-CRM-429", system: "CRM", matchPattern: "rate_limit|429|quota_exceeded", action: "L2_RETRY", remediation: "Enable bounded exponential backoff and batch CRM upsert window." },
  { ruleId: "RB-EMAIL-502", system: "EMAIL_PIPELINE", matchPattern: "smtp_timeout|attachment_parse_err", action: "L2_RETRY", remediation: "Replay queued MIME payload and verify relay connector health." },
  { ruleId: "RB-DOC-403", system: "DOCUMENT_STORE", matchPattern: "acl_denied|token_revoked", action: "LOCAL_CONFIG_FIX", remediation: "Validate service principal permission scope against document workspace." },
  { ruleId: "RB-CORE-500", system: "CORE_LEDGER", matchPattern: "schema_mismatch|null_pointer|panic", action: "L3_CORE_ESCALATE", remediation: "Package deterministic trace and escalate to core engineering pod." },
];

const VALID_SYSTEMS = new Set<IntegrationSystem>(["CRM", "SSO", "EMAIL_PIPELINE", "DOCUMENT_STORE", "CORE_LEDGER"]);
const VALID_SEVERITIES = new Set<SeverityTier>(["P1", "P2", "P3", "P4"]);
const SECRET_RE = /(Bearer\s+[A-Za-z0-9._-]+|api[_-]?key\s*=\s*[^\s,;]+|token\s*=\s*[^\s,;]+)/gi;

function validateTrace(trace: IncidentTraceInput): void {
  if (!trace || typeof trace !== "object") throw new ValidationError("trace payload must be an object");
  if (!trace.traceId?.trim()) throw new ValidationError("traceId must be non-empty");
  if (!trace.market?.trim()) throw new ValidationError("market must be non-empty");
  if (!VALID_SYSTEMS.has(trace.system)) throw new ValidationError(`unsupported integration system: ${String(trace.system)}`);
  if (!VALID_SEVERITIES.has(trace.severity)) throw new ValidationError(`unsupported severity: ${String(trace.severity)}`);
  if (!Number.isInteger(trace.httpStatus) || trace.httpStatus < 100 || trace.httpStatus > 599) {
    throw new ValidationError(`httpStatus must be integer in 100..599, got ${trace.httpStatus}`);
  }
  if (!Number.isFinite(trace.elapsedMinutes) || trace.elapsedMinutes < 0) {
    throw new ValidationError("elapsedMinutes must be a finite non-negative number");
  }
  if (!Array.isArray(trace.logs) || trace.logs.length === 0 || !trace.logs.some((l) => l.trim().length > 0)) {
    throw new ValidationError("logs must contain at least one non-empty line");
  }
}

export async function triageIncidentWithConnectors(
  trace: IncidentTraceInput,
  rules: readonly RunbookRule[] = DEFAULT_RUNBOOK_RULES,
  traceFetcher?: (traceId: string) => Promise<string[]>
): Promise<EscalationPacket> {
  validateTrace(trace);
  let rawLogs = trace.logs;
  if (traceFetcher) {
    try {
      const fetched = await traceFetcher(trace.traceId);
      if (!Array.isArray(fetched) || fetched.length === 0) {
        throw new OncallTraceError(`Connector traceFetcher returned empty payload for ${trace.traceId}`);
      }
      rawLogs = fetched;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new OncallTraceError(`Failed to fetch connector trace for ${trace.traceId}: ${msg}`);
    }
  }

  const sanitizedLogs = rawLogs.map((l) => l.replace(SECRET_RE, "[REDACTED_SECRET]").trim()).filter(Boolean);
  const combined = sanitizedLogs.join("\n").toLowerCase();
  const slaLimitMinutes = SLA_BUDGET_MINUTES[trace.severity];
  const slaBreached = trace.elapsedMinutes > slaLimitMinutes;
  const matched = rules.find((r) => r.system === trace.system && new RegExp(r.matchPattern, "i").test(combined)) ?? null;

  let decision: EscalationDecision = matched?.action ?? (trace.httpStatus >= 500 ? "L3_CORE_ESCALATE" : "L2_RETRY");
  if (slaBreached || (trace.severity === "P1" && trace.httpStatus >= 500)) {
    decision = "L3_CORE_ESCALATE";
  }

  const remediation = matched?.remediation ?? (decision === "L3_CORE_ESCALATE" ? "Attach sanitized trace and escalate to L3 core pod." : "Execute L2 connector retry and monitor latency.");
  const canonical = JSON.stringify({
    traceId: trace.traceId.trim(),
    market: trace.market.trim().toLowerCase(),
    system: trace.system,
    severity: trace.severity,
    decision,
    matchedRuleId: matched?.ruleId ?? null,
    slaBreached,
    sortedLogs: [...sanitizedLogs].sort(),
  });

  return {
    traceId: trace.traceId.trim(),
    market: trace.market.trim(),
    system: trace.system,
    severity: trace.severity,
    decision,
    matchedRuleId: matched?.ruleId ?? null,
    slaLimitMinutes,
    slaBreached,
    remediation,
    sanitizedLogs,
    handoffDigestSha256: createHash("sha256").update(canonical).digest("hex"),
  };
}

export const GOLDEN_ONCALL_EVAL_CASES: readonly OncallEvalCase[] = [
  { caseId: "c1", trace: { traceId: "t-1", market: "SG", system: "SSO", severity: "P2", httpStatus: 401, elapsedMinutes: 15, logs: ["saml_expired for tenant"] }, expectedDecision: "LOCAL_CONFIG_FIX", expectedSlaBreached: false },
  { caseId: "c2", trace: { traceId: "t-2", market: "SG", system: "CRM", severity: "P3", httpStatus: 429, elapsedMinutes: 30, logs: ["crm api quota_exceeded"] }, expectedDecision: "L2_RETRY", expectedSlaBreached: false },
  { caseId: "c3", trace: { traceId: "t-3", market: "MY", system: "EMAIL_PIPELINE", severity: "P2", httpStatus: 502, elapsedMinutes: 20, logs: ["smtp_timeout relay 2"] }, expectedDecision: "L2_RETRY", expectedSlaBreached: false },
  { caseId: "c4", trace: { traceId: "t-4", market: "SG", system: "DOCUMENT_STORE", severity: "P3", httpStatus: 403, elapsedMinutes: 60, logs: ["acl_denied folder 7"] }, expectedDecision: "LOCAL_CONFIG_FIX", expectedSlaBreached: false },
  { caseId: "c5", trace: { traceId: "t-5", market: "SG", system: "CORE_LEDGER", severity: "P2", httpStatus: 500, elapsedMinutes: 10, logs: ["schema_mismatch column"] }, expectedDecision: "L3_CORE_ESCALATE", expectedSlaBreached: false },
  { caseId: "c6", trace: { traceId: "t-6", market: "ID", system: "SSO", severity: "P1", httpStatus: 401, elapsedMinutes: 15, logs: ["invalid_assertion kid"] }, expectedDecision: "LOCAL_CONFIG_FIX", expectedSlaBreached: false },
  { caseId: "c7", trace: { traceId: "t-7", market: "ID", system: "SSO", severity: "P1", httpStatus: 401, elapsedMinutes: 16, logs: ["invalid_assertion kid"] }, expectedDecision: "L3_CORE_ESCALATE", expectedSlaBreached: true },
  { caseId: "c8", trace: { traceId: "t-8", market: "TH", system: "CRM", severity: "P2", httpStatus: 429, elapsedMinutes: 61, logs: ["rate_limit exceeded"] }, expectedDecision: "L3_CORE_ESCALATE", expectedSlaBreached: true },
  { caseId: "c9", trace: { traceId: "t-9", market: "SG", system: "EMAIL_PIPELINE", severity: "P1", httpStatus: 503, elapsedMinutes: 5, logs: ["smtp_timeout upstream"] }, expectedDecision: "L3_CORE_ESCALATE", expectedSlaBreached: false },
  { caseId: "c10", trace: { traceId: "t-10", market: "SG", system: "DOCUMENT_STORE", severity: "P4", httpStatus: 403, elapsedMinutes: 2000, logs: ["token_revoked"] }, expectedDecision: "L3_CORE_ESCALATE", expectedSlaBreached: true },
  { caseId: "c11", trace: { traceId: "t-11", market: "SG", system: "SSO", severity: "P3", httpStatus: 401, elapsedMinutes: 240, logs: ["jwks_timeout edge"] }, expectedDecision: "LOCAL_CONFIG_FIX", expectedSlaBreached: false },
  { caseId: "c12", trace: { traceId: "t-12", market: "VN", system: "CRM", severity: "P3", httpStatus: 500, elapsedMinutes: 10, logs: ["unknown upstream panic"] }, expectedDecision: "L3_CORE_ESCALATE", expectedSlaBreached: false },
];

export async function evaluateOncallTriageSuite(cases: readonly OncallEvalCase[] = GOLDEN_ONCALL_EVAL_CASES): Promise<OncallEvalReport> {
  let baselinePassed = 0;
  let triagePassed = 0;
  for (const c of cases) {
    // Naive baseline: always recommends L2_RETRY without inspecting runbooks or SLA limits
    if ("L2_RETRY" === c.expectedDecision && !c.expectedSlaBreached) baselinePassed += 1;
    const res = await triageIncidentWithConnectors(c.trace);
    if (res.decision === c.expectedDecision && res.slaBreached === c.expectedSlaBreached) triagePassed += 1;
  }
  const n = cases.length || 1;
  return {
    totalCases: cases.length,
    baselinePassed,
    triagePassed,
    baselineRate: Number((baselinePassed / n).toFixed(4)),
    triageRate: Number((triagePassed / n).toFixed(4)),
  };
}

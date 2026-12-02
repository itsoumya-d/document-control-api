import { createHash } from "node:crypto";
import { ValidationError } from "./service.js";

export type EnforcementMode = "ENFORCE" | "AUDIT_ONLY";
export type ResponseActionType = "ISOLATE_HOST" | "TERMINATE_PROCESS" | "QUARANTINE_FILE" | "COLLECT_FORENSICS";

export interface PolicyRuleSpec {
  ruleId: string;
  enabled: boolean;
  target: string;
  action: "BLOCK" | "ALERT";
  exceptionReason?: string;
}

export interface SecurityPolicyInput {
  policyId: string;
  enforcementMode: EnforcementMode;
  maxIsolationMinutes: number;
  retentionDays: number;
  rules: PolicyRuleSpec[];
}

export interface PolicyEvaluationResult {
  policyId: string;
  valid: boolean;
  securityScore: number;
  findings: string[];
  digestSha256: string;
}

export interface ResponseActionRequest {
  actionType: ResponseActionType;
  hostId: string;
  actor: string;
  justification: string;
  evidenceSha256?: string;
  forensicsQuery?: string;
}

export interface ResponseActionAuditResult {
  approved: boolean;
  actionType: ResponseActionType;
  hostId: string;
  auditId: string;
  blockedReasons: string[];
}

const VALID_MODES = new Set<EnforcementMode>(["ENFORCE", "AUDIT_ONLY"]);
const VALID_ACTIONS = new Set<ResponseActionType>([
  "ISOLATE_HOST",
  "TERMINATE_PROCESS",
  "QUARANTINE_FILE",
  "COLLECT_FORENSICS",
]);
const SHA256_HEX_RX = /^[0-9a-f]{64}$/i;
const MUTATING_SQL_RX = /\b(DROP|DELETE|UPDATE|INSERT|ALTER|TRUNCATE|ATTACH)\b/i;

function policyDigest(policy: SecurityPolicyInput): string {
  const canonical = {
    policyId: policy.policyId.trim(),
    enforcementMode: policy.enforcementMode,
    maxIsolationMinutes: policy.maxIsolationMinutes,
    retentionDays: policy.retentionDays,
    rules: [...policy.rules]
      .map((r) => ({
        ruleId: r.ruleId.trim(),
        enabled: r.enabled,
        target: r.target.trim(),
        action: r.action,
      }))
      .sort((a, b) => a.ruleId.localeCompare(b.ruleId)),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Validate and score an endpoint security policy configuration deterministically. */
export function evaluateSecurityPolicy(input: SecurityPolicyInput): PolicyEvaluationResult {
  if (!input || typeof input !== "object") throw new ValidationError("policy payload must be an object");
  if (!input.policyId || !input.policyId.trim()) throw new ValidationError("policyId must be non-empty");
  if (!VALID_MODES.has(input.enforcementMode)) {
    throw new ValidationError(`unsupported enforcementMode: ${String(input.enforcementMode)}`);
  }
  if (!Number.isInteger(input.maxIsolationMinutes) || input.maxIsolationMinutes < 1 || input.maxIsolationMinutes > 10080) {
    throw new ValidationError("maxIsolationMinutes must be an integer between 1 and 10080");
  }
  if (!Number.isInteger(input.retentionDays) || input.retentionDays < 1) {
    throw new ValidationError("retentionDays must be an integer >= 1");
  }
  if (!Array.isArray(input.rules) || input.rules.length === 0) {
    throw new ValidationError("rules must be a non-empty array");
  }

  const findings: string[] = [];
  const seenRules = new Set<string>();
  let score = 100;

  if (input.enforcementMode === "AUDIT_ONLY") {
    score -= 20;
    findings.push("policy is in AUDIT_ONLY mode and will not block active threats");
  }

  for (const rule of input.rules) {
    if (!rule.ruleId || !rule.ruleId.trim()) throw new ValidationError("every rule must define a non-empty ruleId");
    const id = rule.ruleId.trim();
    if (seenRules.has(id)) {
      findings.push(`duplicate ruleId: ${id}`);
      score -= 15;
    }
    seenRules.add(id);
    if (rule.target.trim() === "*" && (!rule.exceptionReason || !rule.exceptionReason.trim())) {
      findings.push(`wildcard target on rule ${id} requires exceptionReason`);
      score -= 25;
    }
    if (!rule.enabled) {
      findings.push(`rule ${id} is disabled`);
      score -= 10;
    }
  }

  const bounded = Math.max(0, score);
  return {
    policyId: input.policyId.trim(),
    valid: findings.every((f) => !f.startsWith("duplicate") && !f.startsWith("wildcard")),
    securityScore: bounded,
    findings,
    digestSha256: policyDigest(input),
  };
}

/** Validate and audit an endpoint response or read-only forensics query action. */
export async function auditResponseAction(
  req: ResponseActionRequest,
  auditSink?: (record: ResponseActionAuditResult) => Promise<void> | void
): Promise<ResponseActionAuditResult> {
  if (!req || typeof req !== "object") throw new ValidationError("response action payload must be an object");
  if (!VALID_ACTIONS.has(req.actionType)) throw new ValidationError(`unsupported actionType: ${String(req.actionType)}`);
  if (!req.hostId || !req.hostId.trim()) throw new ValidationError("hostId must be non-empty");
  if (!req.actor || !req.actor.trim()) throw new ValidationError("actor must be non-empty");
  if (!req.justification || req.justification.trim().length < 8) {
    throw new ValidationError("justification must be at least 8 characters");
  }

  const blockedReasons: string[] = [];
  if (req.actionType === "QUARANTINE_FILE") {
    if (!req.evidenceSha256 || !SHA256_HEX_RX.test(req.evidenceSha256.trim())) {
      blockedReasons.push("QUARANTINE_FILE requires valid 64-char evidenceSha256");
    }
  }
  if (req.actionType === "COLLECT_FORENSICS") {
    const q = (req.forensicsQuery ?? "").trim();
    if (!q) {
      blockedReasons.push("COLLECT_FORENSICS requires non-empty forensicsQuery");
    } else if (MUTATING_SQL_RX.test(q)) {
      blockedReasons.push("forensicsQuery rejected: mutating SQL statements are forbidden");
    }
  }

  const auditId = createHash("sha256")
    .update(`${req.actionType}|${req.hostId.trim()}|${req.actor.trim()}|${req.justification.trim()}`)
    .digest("hex")
    .slice(0, 16);

  const result: ResponseActionAuditResult = {
    approved: blockedReasons.length === 0,
    actionType: req.actionType,
    hostId: req.hostId.trim(),
    auditId,
    blockedReasons,
  };

  if (auditSink) {
    await auditSink(result);
  }
  return result;
}

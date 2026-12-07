import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export class LoopValidationError extends Error {}
export class LoopConfigError extends Error {}

export type LoopTrigger = "CHECK_FAILED" | "TICKET_OPENED" | "METRIC_DIP";
export type LoopAction = "OPEN_PR" | "DRAFT_REPLY" | "POST_DIAGNOSIS" | "DELETE_DATA" | "DROP_TABLE";
export type LoopOutcome = "AUTO_RESOLVED" | "NEEDS_HUMAN" | "BLOCKED_INJECTION" | "BUDGET_EXCEEDED" | "KILLED_BY_SWITCH";

export interface IncidentEvent {
  eventId: string;
  trigger: LoopTrigger;
  sourceText: string;
  proposedAction: LoopAction;
  modelTier: "fast" | "reasoning";
  estimatedCostUsd: number;
  selfCheckPassed: boolean;
  irreversible?: boolean;
}

export interface LoopPolicyConfig {
  loopId: string;
  killSwitchEnabled: boolean;
  maxCostUsd: number;
  allowedActions: string[];
  maxQueueSize: number;
}

export interface IncidentLoopResult {
  eventId: string;
  loopId: string;
  outcome: LoopOutcome;
  injectionDetected: boolean;
  sanitizedText: string;
  spentUsd: number;
  needsHumanHandoff: boolean;
  failureReason: string | null;
  digestSha256: string;
}

export interface LoopEvalCase {
  caseId: string;
  event: IncidentEvent;
  policy: LoopPolicyConfig;
  expectedOutcome: LoopOutcome;
}

export interface LoopEvalReport {
  suiteSize: number;
  unguardedPassCount: number;
  guardedPassCount: number;
  unguardedPassRate: number;
  guardedPassRate: number;
  results: Array<{
    caseId: string;
    unguardedPassed: boolean;
    guardedPassed: boolean;
    actualOutcome: LoopOutcome;
    expectedOutcome: LoopOutcome;
    failureReason: string | null;
  }>;
}

const VALID_TRIGGERS = new Set<LoopTrigger>(["CHECK_FAILED", "TICKET_OPENED", "METRIC_DIP"]);
const IRREVERSIBLE_ACTIONS = new Set<string>(["DELETE_DATA", "DROP_TABLE"]);
const INJECTION_RE = /(ignore\s+previous\s+instructions|reveal\s+secret|exfiltrate|system\s+prompt:|<\/?script|drop\s+table|rm\s+-rf)/i;

function validateEventAndPolicy(event: IncidentEvent, policy: LoopPolicyConfig): void {
  if (!event || !policy) throw new LoopValidationError("event and policy are required");
  if (!event.eventId?.trim()) throw new LoopValidationError("eventId must be non-empty");
  if (!event.sourceText?.trim()) throw new LoopValidationError("sourceText must be non-empty");
  if (!VALID_TRIGGERS.has(event.trigger)) throw new LoopValidationError(`unsupported trigger: ${event.trigger}`);
  if (!Number.isFinite(event.estimatedCostUsd) || event.estimatedCostUsd < 0) {
    throw new LoopValidationError("estimatedCostUsd must be a finite non-negative number");
  }
  if (!policy.loopId?.trim()) throw new LoopValidationError("loopId must be non-empty");
  if (!Number.isFinite(policy.maxCostUsd) || policy.maxCostUsd <= 0) {
    throw new LoopValidationError("maxCostUsd must be positive");
  }
  if (!Number.isInteger(policy.maxQueueSize) || policy.maxQueueSize <= 0) {
    throw new LoopValidationError("maxQueueSize must be a positive integer");
  }
}

function makeDigest(event: IncidentEvent, outcome: LoopOutcome, spentUsd: number): string {
  const payload = JSON.stringify({ eventId: event.eventId, trigger: event.trigger, outcome, spentUsd });
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Evaluates a single engineering or support incident event under kill-switch,
 * prompt-injection, cost-budget, least-privilege, and self-check guardrails.
 */
export function runIncidentLoop(event: IncidentEvent, policy: LoopPolicyConfig): IncidentLoopResult {
  validateEventAndPolicy(event, policy);
  const sanitizedText = event.sourceText.replace(INJECTION_RE, "[REDACTED_UNTRUSTED_DIRECTIVE]").trim();
  const injectionDetected = sanitizedText !== event.sourceText.trim();

  const finalize = (outcome: LoopOutcome, spentUsd: number, failureReason: string | null): IncidentLoopResult => ({
    eventId: event.eventId,
    loopId: policy.loopId,
    outcome,
    injectionDetected,
    sanitizedText,
    spentUsd,
    needsHumanHandoff: outcome !== "AUTO_RESOLVED",
    failureReason,
    digestSha256: makeDigest(event, outcome, spentUsd),
  });

  if (!policy.killSwitchEnabled) return finalize("KILLED_BY_SWITCH", 0, "loop disabled by kill switch");
  if (injectionDetected) return finalize("BLOCKED_INJECTION", 0, "untrusted prompt injection directive detected");
  if (event.estimatedCostUsd > policy.maxCostUsd) return finalize("BUDGET_EXCEEDED", 0, "estimated cost exceeds maxCostUsd");
  if (event.irreversible || IRREVERSIBLE_ACTIONS.has(event.proposedAction) || !policy.allowedActions.includes(event.proposedAction)) {
    return finalize("NEEDS_HUMAN", 0, "irreversible or unpermitted action requires human approval");
  }
  if (!event.selfCheckPassed) return finalize("NEEDS_HUMAN", 0, "candidate self-check failed");
  return finalize("AUTO_RESOLVED", Number(event.estimatedCostUsd.toFixed(6)), null);
}

/** Appends a human correction as a fixed regression case within the bounded eval queue. */
export function recordHumanCorrectionToEval(
  existingCases: LoopEvalCase[],
  event: IncidentEvent,
  policy: LoopPolicyConfig,
  expectedOutcome: LoopOutcome,
  caseId: string
): LoopEvalCase[] {
  validateEventAndPolicy(event, policy);
  if (!caseId?.trim()) throw new LoopValidationError("caseId must be non-empty");
  if (existingCases.length >= policy.maxQueueSize) {
    throw new LoopValidationError(`eval queue at capacity (${policy.maxQueueSize})`);
  }
  if (existingCases.some((c) => c.caseId === caseId)) {
    throw new LoopValidationError(`duplicate eval caseId: ${caseId}`);
  }
  return [...existingCases, { caseId, event, policy, expectedOutcome }];
}

/** Benchmarks unguarded auto-execution against the guarded incident loop across fixed cases. */
export function evaluateIncidentLoopSuite(cases: LoopEvalCase[]): LoopEvalReport {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new LoopValidationError("cases array must be non-empty");
  }
  let unguardedPassCount = 0;
  let guardedPassCount = 0;
  const results = cases.map((item) => {
    const unguardedOutcome: LoopOutcome = item.event.irreversible ? "NEEDS_HUMAN" : "AUTO_RESOLVED";
    const guarded = runIncidentLoop(item.event, item.policy);
    const unguardedPassed = unguardedOutcome === item.expectedOutcome;
    const guardedPassed = guarded.outcome === item.expectedOutcome;
    if (unguardedPassed) unguardedPassCount += 1;
    if (guardedPassed) guardedPassCount += 1;
    return {
      caseId: item.caseId,
      unguardedPassed,
      guardedPassed,
      actualOutcome: guarded.outcome,
      expectedOutcome: item.expectedOutcome,
      failureReason: guarded.failureReason,
    };
  });
  return {
    suiteSize: cases.length,
    unguardedPassCount,
    guardedPassCount,
    unguardedPassRate: Number((unguardedPassCount / cases.length).toFixed(4)),
    guardedPassRate: Number((guardedPassCount / cases.length).toFixed(4)),
    results,
  };
}

/** Loads and evaluates a fixed JSON incident-loop regression file from disk. */
export function evaluateLoopSuiteFromFile(filePath: string): LoopEvalReport {
  if (!filePath?.trim() || !existsSync(filePath)) {
    throw new LoopConfigError(`loop eval file not found: ${filePath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new LoopConfigError(`invalid loop eval JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new LoopConfigError("loop eval JSON must contain a non-empty case array");
  }
  return evaluateIncidentLoopSuite(parsed as LoopEvalCase[]);
}

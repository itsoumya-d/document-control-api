import { createHash } from "node:crypto";

export type TenantRole = "viewer" | "editor" | "admin" | "service";
export type ResourceAction = "read" | "write" | "delete" | "export" | "rotate_secret";
export type SecretGuardCode =
  | "EMPTY_INPUT"
  | "MALFORMED_SPEC"
  | "SECRET_PROVIDER_FAILED"
  | "CIRCUIT_OPEN";

export class SecretGuardError extends Error {
  readonly code: SecretGuardCode;
  constructor(code: SecretGuardCode, message: string) {
    super(message);
    this.name = "SecretGuardError";
    this.code = code;
  }
}

export interface AccessActor {
  id: string;
  tenantId: string;
  role: TenantRole;
}

export interface AccessResource {
  id: string;
  tenantId: string;
  action: ResourceAction;
}

export interface SecureAccessRequest {
  actor: AccessActor;
  resource: AccessResource;
  payload: string;
  secretRef?: string;
}

export interface SecureAccessDecision {
  allowed: boolean;
  violations: string[];
  redactedPayload: string;
  secretDigest: string | null;
}

export interface SecureAccessDeps {
  secretProvider?: (ref: string) => Promise<string>;
  breaker?: SecretCircuitBreaker;
}

const ROLE_ACTIONS: Record<TenantRole, ReadonlySet<ResourceAction>> = {
  viewer: new Set<ResourceAction>(["read"]),
  editor: new Set<ResourceAction>(["read", "write"]),
  admin: new Set<ResourceAction>(["read", "write", "delete", "export", "rotate_secret"]),
  service: new Set<ResourceAction>(["read", "write", "export"]),
};

const SECRET_REF_RE = /^(?:vault|aws-sm|gcp-sm):\/\/[A-Za-z0-9._\-/]+$/;

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bghp_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GH_TOKEN]"],
];

export class SecretCircuitBreaker {
  private failures = 0;
  private readonly threshold: number;

  constructor(threshold = 3) {
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new SecretGuardError("MALFORMED_SPEC", "circuit breaker threshold must be >= 1");
    }
    this.threshold = threshold;
  }

  isOpen(): boolean {
    return this.failures >= this.threshold;
  }

  recordSuccess(): void {
    this.failures = 0;
  }

  recordFailure(): void {
    this.failures += 1;
  }
}

export function redactSecretText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function validateRequest(req: SecureAccessRequest): void {
  if (!req || typeof req !== "object") {
    throw new SecretGuardError("EMPTY_INPUT", "access request is required");
  }
  if (!req.actor || typeof req.actor.id !== "string" || !req.actor.id.trim() || !req.actor.tenantId?.trim()) {
    throw new SecretGuardError("MALFORMED_SPEC", "actor id and tenantId must be non-empty");
  }
  if (!req.resource || typeof req.resource.id !== "string" || !req.resource.id.trim() || !req.resource.tenantId?.trim()) {
    throw new SecretGuardError("MALFORMED_SPEC", "resource id and tenantId must be non-empty");
  }
  if (typeof req.payload !== "string") {
    throw new SecretGuardError("MALFORMED_SPEC", "payload must be a string");
  }
  if (req.secretRef !== undefined && !SECRET_REF_RE.test(req.secretRef)) {
    throw new SecretGuardError("MALFORMED_SPEC", "secretRef must use vault://, aws-sm://, or gcp-sm:// URI scheme");
  }
}

export async function evaluateSecureAccess(
  req: SecureAccessRequest,
  deps: SecureAccessDeps = {}
): Promise<SecureAccessDecision> {
  validateRequest(req);

  const violations: string[] = [];
  if (req.actor.tenantId !== req.resource.tenantId) {
    violations.push("CROSS_TENANT_DENIED");
  }
  const allowedActions = ROLE_ACTIONS[req.actor.role];
  if (!allowedActions || !allowedActions.has(req.resource.action)) {
    violations.push("ROLE_DENIED");
  }

  const redactedPayload = redactSecretText(req.payload);
  if (redactedPayload !== req.payload) {
    violations.push("PLAINTEXT_SECRET_LEAK");
  }

  let secretDigest: string | null = null;
  if (req.secretRef && deps.secretProvider) {
    if (deps.breaker?.isOpen()) {
      throw new SecretGuardError("CIRCUIT_OPEN", "secret provider circuit breaker is open");
    }
    try {
      const secretVal = await deps.secretProvider(req.secretRef);
      if (typeof secretVal !== "string" || secretVal.length === 0) {
        throw new Error("empty secret value");
      }
      deps.breaker?.recordSuccess();
      secretDigest = createHash("sha256").update(secretVal).digest("hex").slice(0, 16);
    } catch (err) {
      deps.breaker?.recordFailure();
      const safeMsg = redactSecretText(err instanceof Error ? err.message : String(err));
      throw new SecretGuardError("SECRET_PROVIDER_FAILED", `secret provider error: ${safeMsg}`);
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
    redactedPayload,
    secretDigest,
  };
}

export async function evaluateTenantSecretSuite(): Promise<{
  totalCases: number;
  naiveCorrect: number;
  guardCorrect: number;
}> {
  const base: SecureAccessRequest = {
    actor: { id: "u-1", tenantId: "t-1", role: "editor" },
    resource: { id: "d-1", tenantId: "t-1", action: "write" },
    payload: "clean context update",
  };
  const cases: Array<[SecureAccessRequest, boolean]> = [
    [base, true],
    [{ ...base, actor: { ...base.actor, role: "viewer" }, resource: { ...base.resource, action: "read" } }, true],
    [{ ...base, actor: { ...base.actor, role: "admin" }, resource: { ...base.resource, action: "rotate_secret" }, secretRef: "vault://prod/t-1/key" }, true],
    [{ ...base, actor: { ...base.actor, role: "service" }, resource: { ...base.resource, action: "export" }, secretRef: "aws-sm://prod/t-1/tok" }, true],
    [{ ...base, actor: { ...base.actor, tenantId: "t-2" } }, false],
    [{ ...base, actor: { ...base.actor, role: "viewer" }, resource: { ...base.resource, action: "delete" } }, false],
    [{ ...base, payload: "leak sk-1234567890abcdefghij" }, false],
    [{ ...base, payload: "aws AKIAIOSFODNN7EXAMPLE" }, false],
    [{ ...base, payload: "ghp_abcdefghijklmnopqrstuvwxyz1234" }, false],
    [{ ...base, payload: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----" }, false],
    [{ ...base, actor: { ...base.actor, role: "editor" }, resource: { ...base.resource, action: "rotate_secret" } }, false],
    [{ ...base, actor: { ...base.actor, tenantId: "t-2", role: "viewer" }, payload: "sk-1234567890abcdefghij" }, false],
  ];

  let naiveCorrect = 0;
  let guardCorrect = 0;
  for (const [req, expected] of cases) {
    const naiveAllowed = ROLE_ACTIONS[req.actor.role]?.has(req.resource.action) ?? false;
    if (naiveAllowed === expected) naiveCorrect += 1;
    const decision = await evaluateSecureAccess(req);
    if (decision.allowed === expected) guardCorrect += 1;
  }
  return { totalCases: cases.length, naiveCorrect, guardCorrect };
}

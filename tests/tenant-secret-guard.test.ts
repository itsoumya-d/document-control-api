import { describe, expect, test } from "vitest";
import {
  SecretCircuitBreaker,
  SecretGuardError,
  evaluateSecureAccess,
  evaluateTenantSecretSuite,
  redactSecretText,
} from "../src/tenant-secret-guard.js";

const validReq = (overrides = {}) => ({
  actor: { id: "u-1", tenantId: "t-acme", role: "editor" as const },
  resource: { id: "doc-9", tenantId: "t-acme", action: "write" as const },
  payload: "Updated quarterly compliance summary.",
  secretRef: "vault://prod/t-acme/openai-key",
  ...overrides,
});

describe("tenant-secret-guard", () => {
  test("normal case allows same-tenant RBAC, valid secretRef, and emits redacted digest", async () => {
    const res = await evaluateSecureAccess(validReq(), {
      secretProvider: async (ref) => `resolved:${ref}`,
    });
    expect(res.allowed).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.secretDigest).toMatch(/^[a-f0-9]{16}$/);
    expect(JSON.stringify(res)).not.toContain("resolved:");
  });

  test("empty and malformed inputs throw coded SecretGuardError", async () => {
    await expect(evaluateSecureAccess(null as never)).rejects.toMatchObject({
      code: "EMPTY_INPUT",
    });
    await expect(
      evaluateSecureAccess(validReq({ secretRef: "http://insecure/key" }))
    ).rejects.toMatchObject({ code: "MALFORMED_SPEC" });
    await expect(
      evaluateSecureAccess(validReq({ actor: { id: " ", tenantId: "t-acme", role: "editor" } }))
    ).rejects.toMatchObject({ code: "MALFORMED_SPEC" });
  });

  test("denies cross-tenant access, unauthorized role, and plaintext secret leaks", async () => {
    const res = await evaluateSecureAccess(
      validReq({
        actor: { id: "u-2", tenantId: "t-other", role: "viewer" },
        resource: { id: "doc-1", tenantId: "t-acme", action: "rotate_secret" },
        payload: "key=sk-1234567890abcdefghijklmnop and AKIAIOSFODNN7EXAMPLE",
      })
    );
    expect(res.allowed).toBe(false);
    expect(res.violations).toEqual(
      expect.arrayContaining(["CROSS_TENANT_DENIED", "ROLE_DENIED", "PLAINTEXT_SECRET_LEAK"])
    );
    expect(res.redactedPayload).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(res.redactedPayload).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  test("boundary values: viewer can read same tenant, cannot write or delete", async () => {
    const readRes = await evaluateSecureAccess(
      validReq({
        actor: { id: "u-3", tenantId: "t-acme", role: "viewer" },
        resource: { id: "doc-2", tenantId: "t-acme", action: "read" },
        secretRef: undefined,
      })
    );
    expect(readRes.allowed).toBe(true);
    const writeRes = await evaluateSecureAccess(
      validReq({
        actor: { id: "u-3", tenantId: "t-acme", role: "viewer" },
        resource: { id: "doc-2", tenantId: "t-acme", action: "write" },
        secretRef: undefined,
      })
    );
    expect(writeRes.allowed).toBe(false);
    expect(writeRes.violations).toContain("ROLE_DENIED");
  });

  test("fault tolerance: provider failures open circuit breaker cleanly with clear error", async () => {
    const breaker = new SecretCircuitBreaker(2);
    const failing = async () => {
      throw new Error("vault timeout");
    };
    await expect(
      evaluateSecureAccess(validReq(), { secretProvider: failing, breaker })
    ).rejects.toMatchObject({ code: "SECRET_PROVIDER_FAILED" });
    await expect(
      evaluateSecureAccess(validReq(), { secretProvider: failing, breaker })
    ).rejects.toMatchObject({ code: "SECRET_PROVIDER_FAILED" });
    try {
      await evaluateSecureAccess(validReq(), { secretProvider: failing, breaker });
      throw new Error("expected CIRCUIT_OPEN");
    } catch (err) {
      expect(err).toBeInstanceOf(SecretGuardError);
      expect((err as SecretGuardError).code).toBe("CIRCUIT_OPEN");
    }
  });

  test("redaction property: known secret patterns never survive redaction", () => {
    const samples = [
      "token sk-projABCDEF123456789012345",
      "aws AKIA1234567890ABCDEF",
      "gh ghp_abcdefghijklmnopqrstuvwxyz1234",
      "pem -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
    ];
    for (const s of samples) {
      const cleaned = redactSecretText(s);
      expect(cleaned).not.toMatch(/sk-[A-Za-z0-9]{16,}/);
      expect(cleaned).not.toMatch(/AKIA[0-9A-Z]{16}/);
      expect(cleaned).not.toMatch(/ghp_[A-Za-z0-9]{20,}/);
      expect(cleaned).not.toContain("BEGIN RSA PRIVATE KEY");
    }
  });

  test("fixed 12-case eval beats naive role-only baseline", async () => {
    const summary = await evaluateTenantSecretSuite();
    expect(summary.totalCases).toBe(12);
    expect(summary.guardCorrect).toBe(12);
    expect(summary.naiveCorrect).toBeLessThan(summary.guardCorrect);
  });
});

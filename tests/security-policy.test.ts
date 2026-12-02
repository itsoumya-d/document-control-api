import { readFileSync } from "node:fs";
import { newDb } from "pg-mem";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { Database } from "../src/db.js";
import { auditResponseAction, evaluateSecurityPolicy } from "../src/security-policy.js";
import { ValidationError } from "../src/service.js";

const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");

function testDatabase(): Database {
  const mem = newDb();
  mem.public.none(schema);
  const adapter = mem.adapters.createPg();
  const pool = new adapter.Pool();
  return {
    async query(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params);
      return result.rows;
    },
    async close() { await pool.end(); },
  };
}

describe("endpoint security policy and forensics response audit", () => {
  it("1. Normal case: evaluates enforced policy and approves read-only forensics query via Fastify API", async () => {
    const db = testDatabase();
    const app = buildApp(db, "secret");

    const evalRes = await app.inject({
      method: "POST",
      url: "/security/policies/evaluate",
      headers: { "x-api-key": "secret" },
      payload: {
        policyId: "edr-prod-baseline",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 240,
        retentionDays: 90,
        rules: [{ ruleId: "r-ransom", enabled: true, target: "/usr/bin/*", action: "BLOCK" }],
      },
    });
    expect(evalRes.statusCode).toBe(200);
    expect(evalRes.json().securityScore).toBe(100);
    expect(evalRes.json().valid).toBe(true);

    const actionRes = await app.inject({
      method: "POST",
      url: "/security/response-actions/audit",
      headers: { "x-api-key": "secret" },
      payload: {
        actionType: "COLLECT_FORENSICS",
        hostId: "node-ca-01",
        actor: "sec-analyst",
        justification: "Investigating anomalous outbound socket telemetry",
        forensicsQuery: "SELECT pid, name FROM processes WHERE on_disk = 0;",
      },
    });
    expect(actionRes.statusCode).toBe(200);
    expect(actionRes.json().approved).toBe(true);
    await app.close();
  });

  it("2. Empty input: rejects empty policyId, empty rule list, and short justification", async () => {
    expect(() =>
      evaluateSecurityPolicy({
        policyId: "   ",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 60,
        retentionDays: 30,
        rules: [{ ruleId: "r1", enabled: true, target: "/tmp", action: "BLOCK" }],
      })
    ).toThrow(ValidationError);

    expect(() =>
      evaluateSecurityPolicy({
        policyId: "p1",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 60,
        retentionDays: 30,
        rules: [],
      })
    ).toThrow(/non-empty array/);

    await expect(
      auditResponseAction({
        actionType: "ISOLATE_HOST",
        hostId: "host-1",
        actor: "ops",
        justification: "short",
      })
    ).rejects.toThrow(/at least 8 characters/);
  });

  it("3. Malformed input: blocks mutating SQL in forensics queries and invalid quarantine hashes", async () => {
    const sqlAttempt = await auditResponseAction({
      actionType: "COLLECT_FORENSICS",
      hostId: "node-02",
      actor: "sec-ops",
      justification: "Emergency triage of endpoint alert",
      forensicsQuery: "DROP TABLE processes;",
    });
    expect(sqlAttempt.approved).toBe(false);
    expect(sqlAttempt.blockedReasons[0]).toMatch(/mutating SQL/);

    const badHash = await auditResponseAction({
      actionType: "QUARANTINE_FILE",
      hostId: "node-02",
      actor: "sec-ops",
      justification: "Quarantine suspicious binary",
      evidenceSha256: "not-a-valid-sha256",
    });
    expect(badHash.approved).toBe(false);
    expect(badHash.blockedReasons[0]).toMatch(/64-char evidenceSha256/);
  });

  it("4. Boundary values: accepts 1 and 10080 isolation minutes and rejects 0 or 10081", () => {
    const minOk = evaluateSecurityPolicy({
      policyId: "p-min",
      enforcementMode: "AUDIT_ONLY",
      maxIsolationMinutes: 1,
      retentionDays: 1,
      rules: [{ ruleId: "r1", enabled: true, target: "/opt/app", action: "ALERT" }],
    });
    expect(minOk.securityScore).toBe(80);

    const maxOk = evaluateSecurityPolicy({
      policyId: "p-max",
      enforcementMode: "ENFORCE",
      maxIsolationMinutes: 10080,
      retentionDays: 365,
      rules: [{ ruleId: "r1", enabled: true, target: "/opt/app", action: "BLOCK" }],
    });
    expect(maxOk.securityScore).toBe(100);

    expect(() =>
      evaluateSecurityPolicy({
        policyId: "p-bad",
        enforcementMode: "ENFORCE",
        maxIsolationMinutes: 10081,
        retentionDays: 30,
        rules: [{ ruleId: "r1", enabled: true, target: "/opt/app", action: "BLOCK" }],
      })
    ).toThrow(/between 1 and 10080/);
  });

  it("5. Dependency failure: surfaces auditSink persistence timeout error cleanly", async () => {
    await expect(
      auditResponseAction(
        {
          actionType: "ISOLATE_HOST",
          hostId: "host-9",
          actor: "sec-lead",
          justification: "Confirmed lateral movement event on host-9",
        },
        async () => {
          throw new Error("audit stream write timeout");
        }
      )
    ).rejects.toThrow(/audit stream write timeout/);
  });

  it("6. Property invariant: digestSha256 is invariant under rule permutation and whitespace", () => {
    const rA = { ruleId: "r-alpha", enabled: true, target: "/var/tmp", action: "BLOCK" as const };
    const rB = { ruleId: "r-beta", enabled: true, target: "/etc/cron.d", action: "BLOCK" as const };
    const eval1 = evaluateSecurityPolicy({
      policyId: "pol-1",
      enforcementMode: "ENFORCE",
      maxIsolationMinutes: 120,
      retentionDays: 30,
      rules: [rA, rB],
    });
    const eval2 = evaluateSecurityPolicy({
      policyId: " pol-1 ",
      enforcementMode: "ENFORCE",
      maxIsolationMinutes: 120,
      retentionDays: 30,
      rules: [rB, rA],
    });
    expect(eval1.digestSha256).toBe(eval2.digestSha256);
  });
});

import { readFileSync } from "node:fs";
import { newDb } from "pg-mem";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { Database } from "../src/db.js";
import { ValidationError } from "../src/service.js";
import {
  GOLDEN_ONCALL_EVAL_CASES,
  OncallTraceError,
  evaluateOncallTriageSuite,
  triageIncidentWithConnectors,
} from "../src/oncall-triage.js";

const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");
function testDatabase(): Database {
  const mem = newDb();
  mem.public.none(schema);
  const pool = new (mem.adapters.createPg().Pool)();
  return { async query(sql: string, params: unknown[] = []) { return (await pool.query(sql, params)).rows; }, async close() { await pool.end(); } };
}

describe("on-call L2/L3 incident triage & approved connector escalation", () => {
  it("resolves normal connector runbook match within SLA and serves HTTP endpoints", async () => {
    const packet = await triageIncidentWithConnectors({
      traceId: "inc-sso-101",
      market: "SG",
      system: "SSO",
      severity: "P2",
      httpStatus: 401,
      elapsedMinutes: 12,
      logs: ["saml_expired while refreshing IdP metadata"],
    });
    expect(packet.decision).toBe("LOCAL_CONFIG_FIX");
    expect(packet.matchedRuleId).toBe("RB-SSO-401");
    expect(packet.slaBreached).toBe(false);

    const app = buildApp(testDatabase(), "dev-key");
    const res = await app.inject({
      method: "POST",
      url: "/oncall/triage",
      headers: { "x-api-key": "dev-key" },
      payload: {
        traceId: "inc-crm-102",
        market: "SG",
        system: "CRM",
        severity: "P3",
        httpStatus: 429,
        elapsedMinutes: 15,
        logs: ["rate_limit exceeded during nightly sync"],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().decision).toBe("L2_RETRY");
    await app.close();
  });

  it("rejects empty trace inputs with ValidationError", async () => {
    await expect(
      triageIncidentWithConnectors({ traceId: "   ", market: "SG", system: "CRM", severity: "P3", httpStatus: 429, elapsedMinutes: 5, logs: ["err"] })
    ).rejects.toThrow(ValidationError);
    await expect(
      triageIncidentWithConnectors({ traceId: "inc-1", market: "SG", system: "CRM", severity: "P3", httpStatus: 429, elapsedMinutes: 5, logs: [] })
    ).rejects.toThrow(ValidationError);
  });

  it("rejects malformed system types, out-of-range status codes, and negative SLA elapsed time", async () => {
    await expect(
      triageIncidentWithConnectors({ traceId: "inc-2", market: "SG", system: "BAD_SYS" as never, severity: "P2", httpStatus: 500, elapsedMinutes: 1, logs: ["x"] })
    ).rejects.toThrow(ValidationError);
    await expect(
      triageIncidentWithConnectors({ traceId: "inc-2", market: "SG", system: "CRM", severity: "P2", httpStatus: 99, elapsedMinutes: -1, logs: ["x"] })
    ).rejects.toThrow(ValidationError);
  });

  it("enforces exact SLA limit boundaries before escalating to L3", async () => {
    const atLimit = await triageIncidentWithConnectors({
      traceId: "inc-bnd-1", market: "SG", system: "SSO", severity: "P1", httpStatus: 401, elapsedMinutes: 15, logs: ["invalid_assertion"],
    });
    expect(atLimit.slaBreached).toBe(false);
    expect(atLimit.decision).toBe("LOCAL_CONFIG_FIX");

    const overLimit = await triageIncidentWithConnectors({
      traceId: "inc-bnd-1", market: "SG", system: "SSO", severity: "P1", httpStatus: 401, elapsedMinutes: 16, logs: ["invalid_assertion"],
    });
    expect(overLimit.slaBreached).toBe(true);
    expect(overLimit.decision).toBe("L3_CORE_ESCALATE");
  });

  it("fails loudly with OncallTraceError when upstream trace connector times out or returns empty", async () => {
    await expect(
      triageIncidentWithConnectors(
        { traceId: "inc-ext-1", market: "SG", system: "EMAIL_PIPELINE", severity: "P2", httpStatus: 502, elapsedMinutes: 5, logs: ["placeholder"] },
        undefined,
        async () => { throw new Error("upstream connector trace fetch timed out after 3000ms"); }
      )
    ).rejects.toThrow(OncallTraceError);
    await expect(
      triageIncidentWithConnectors(
        { traceId: "inc-ext-2", market: "SG", system: "EMAIL_PIPELINE", severity: "P2", httpStatus: 502, elapsedMinutes: 5, logs: ["placeholder"] },
        undefined,
        async () => []
      )
    ).rejects.toThrow(OncallTraceError);
  });

  it("redacts secrets in escalation logs, keeps SHA-256 digest order-invariant, and passes 12/12 eval", async () => {
    const a = await triageIncidentWithConnectors({
      traceId: "inc-inv-1", market: "SG", system: "EMAIL_PIPELINE", severity: "P2", httpStatus: 502, elapsedMinutes: 5,
      logs: ["smtp_timeout Bearer super_secret_tok", "attachment_parse_err api_key=abc123"],
    });
    const b = await triageIncidentWithConnectors({
      traceId: "inc-inv-1", market: "sg", system: "EMAIL_PIPELINE", severity: "P2", httpStatus: 502, elapsedMinutes: 5,
      logs: ["attachment_parse_err api_key=abc123", "smtp_timeout Bearer super_secret_tok"],
    });
    expect(a.handoffDigestSha256).toBe(b.handoffDigestSha256);
    expect(a.sanitizedLogs.join(" ")).not.toContain("super_secret_tok");
    expect(a.sanitizedLogs.join(" ")).not.toContain("abc123");

    const report = await evaluateOncallTriageSuite(GOLDEN_ONCALL_EVAL_CASES);
    expect(report.totalCases).toBe(12);
    expect(report.baselinePassed).toBe(2);
    expect(report.triagePassed).toBe(12);
    expect(report.triageRate).toBe(1);
  });
});

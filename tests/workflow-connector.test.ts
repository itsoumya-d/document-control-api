import { readFileSync } from "node:fs";
import { newDb } from "pg-mem";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { Database } from "../src/db.js";
import { ValidationError } from "../src/service.js";
import { GOLDEN_WORKFLOW_EVAL_CASES, WorkflowConnectorEngine, evaluateWorkflowRollout, validateWorkflowRequest } from "../src/workflow-connector.js";

const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");
function testDatabase(): Database {
  const mem = newDb();
  mem.public.none(schema);
  const pool = new (mem.adapters.createPg().Pool)();
  return {
    async query(sql: string, params: unknown[] = []) { return (await pool.query(sql, params)).rows; },
    async close() { await pool.end(); },
  };
}

describe("customer tool workflow connectors and rollout eval", () => {
  it("1. Normal case: executes multi-step workflow and evaluates cases via Fastify endpoints", async () => {
    const app = buildApp(testDatabase(), "secret");
    const runRes = await app.inject({
      method: "POST", url: "/integrations/workflows/run", headers: { "x-api-key": "secret" },
      payload: {
        workspaceId: "ws-ops", workflowId: "wf-onboard", idempotencyKey: "run-001", actor: "ops-agent",
        steps: [
          { stepId: "sync-doc", connector: "DOCUMENT_SYNC", timeoutMs: 250, required: true, payload: { docId: 12 } },
          { stepId: "crm-push", connector: "CRM_UPSERT", dependsOn: ["sync-doc"], timeoutMs: 250, required: true, payload: { account: "ac-9" } },
          { stepId: "notify", connector: "WEBHOOK_NOTIFY", dependsOn: ["crm-push"], timeoutMs: 250, required: false, payload: { channel: "ops" } },
        ],
      },
    });
    expect(runRes.statusCode).toBe(200);
    expect(runRes.json().status).toBe("COMPLETED");
    expect(runRes.json().traces).toHaveLength(3);
    expect(runRes.json().digestSha256).toMatch(/^[0-9a-f]{64}$/);

    const evalRes = await app.inject({
      method: "POST", url: "/integrations/workflows/evaluate", headers: { "x-api-key": "secret" },
      payload: { cases: GOLDEN_WORKFLOW_EVAL_CASES },
    });
    expect(evalRes.statusCode).toBe(200);
    expect(evalRes.json().passedCases).toBe(12);
    expect(evalRes.json().passRate).toBe(1.0);
    await app.close();
  });

  it("2. Empty input: rejects empty ids, empty steps, and empty eval array", async () => {
    const engine = new WorkflowConnectorEngine();
    await expect(engine.execute({ workspaceId: "  ", workflowId: "wf", idempotencyKey: "k1", actor: "a", steps: [] })).rejects.toThrow(ValidationError);
    expect(() => validateWorkflowRequest({ workspaceId: "w", workflowId: "wf", idempotencyKey: "k1", actor: "a", steps: [] })).toThrow(/between 1 and 10/);
    expect(() => evaluateWorkflowRollout([])).toThrow(/non-empty array/);
  });

  it("3. Malformed input: rejects duplicate stepIds and unknown/forward dependsOn refs", () => {
    expect(() => validateWorkflowRequest({
      workspaceId: "w1", workflowId: "wf1", idempotencyKey: "k2", actor: "ops",
      steps: [
        { stepId: "s1", connector: "DOCUMENT_SYNC", timeoutMs: 100, required: true, payload: {} },
        { stepId: "s1", connector: "CRM_UPSERT", timeoutMs: 100, required: true, payload: {} },
      ],
    })).toThrow(/duplicate stepId/);
    expect(() => validateWorkflowRequest({
      workspaceId: "w1", workflowId: "wf1", idempotencyKey: "k3", actor: "ops",
      steps: [{ stepId: "s1", connector: "CRM_UPSERT", dependsOn: ["future-step"], timeoutMs: 100, required: true, payload: {} }],
    })).toThrow(/unknown or forward step/);
  });

  it("4. Boundary values: accepts timeoutMs 1 and 30000 and rejects 0 or 30001", () => {
    const mk = (timeoutMs: number) => ({ workspaceId: "w1", workflowId: "wf1", idempotencyKey: "k", actor: "ops", steps: [{ stepId: "s1", connector: "TICKET_DISPATCH" as const, timeoutMs, required: true, payload: {} }] });
    expect(() => validateWorkflowRequest(mk(1))).not.toThrow();
    expect(() => validateWorkflowRequest(mk(30000))).not.toThrow();
    expect(() => validateWorkflowRequest(mk(0))).toThrow(/between 1 and 30000/);
    expect(() => validateWorkflowRequest(mk(30001))).toThrow(/between 1 and 30000/);
  });

  it("5. Dependency failure: contains required connector timeout and blocks downstream steps cleanly", async () => {
    const engine = new WorkflowConnectorEngine();
    const res = await engine.execute({
      workspaceId: "ws-fail", workflowId: "wf-timeout", idempotencyKey: "run-timeout-1", actor: "ops",
      steps: [
        { stepId: "fetch-doc", connector: "DOCUMENT_SYNC", timeoutMs: 25, required: true, payload: {} },
        { stepId: "push-crm", connector: "CRM_UPSERT", dependsOn: ["fetch-doc"], timeoutMs: 200, required: true, payload: {} },
      ],
    }, async () => { await new Promise((r) => setTimeout(r, 80)); return { ok: true }; });
    expect(res.status).toBe("FAILED");
    expect(res.traces[0].status).toBe("FAILED_BLOCKED");
    expect(res.traces[0].error).toMatch(/timed out after 25ms/);
    expect(res.traces[1].status).toBe("SKIPPED_DEPENDENCY");
  });

  it("6. Property invariant: idempotency key prevents duplicate side effects and 12-case eval beats baseline", async () => {
    const engine = new WorkflowConnectorEngine();
    let calls = 0;
    const req = { workspaceId: "ws-idem", workflowId: "wf-idem", idempotencyKey: "idem-99", actor: "ops", steps: [{ stepId: "s1", connector: "TICKET_DISPATCH" as const, timeoutMs: 200, required: true, payload: { id: 1 } }] };
    const exec = async () => { calls += 1; return { ok: true, latencyMs: 4, output: { ticket: `T-${calls}` } }; };
    const first = await engine.execute(req, exec);
    const second = await engine.execute(req, exec);
    expect(calls).toBe(1);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.digestSha256).toBe(first.digestSha256);

    const evalReport = evaluateWorkflowRollout(GOLDEN_WORKFLOW_EVAL_CASES);
    expect(evalReport.baselineRate).toBeLessThan(evalReport.passRate);
    expect(evalReport.passedCases).toBe(12);
  });
});

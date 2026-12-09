import { readFileSync } from "node:fs";
import { newDb } from "pg-mem";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { Database } from "../src/db.js";
import { GOLDEN_RETRIEVAL_CORPUS } from "../src/retrieval-eval.js";
import {
  ProviderAdapterError,
  evaluateProviderRagSuite,
  runProviderRagQuery,
  type AiProvider,
} from "../src/ai-provider-rag.js";
import { ValidationError } from "../src/service.js";

const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");
function testDatabase(): Database {
  const mem = newDb();
  mem.public.none(schema);
  const pool = new (mem.adapters.createPg().Pool)();
  return { async query(sql: string, params: unknown[] = []) { return (await pool.query(sql, params)).rows; }, async close() { await pool.end(); } };
}

describe("ai-provider-rag orchestration & eval", () => {
  it("routes grounded query across normal corpus with telemetry and Fastify HTTP 200", async () => {
    const res = await runProviderRagQuery({
      provider: "openai",
      query: "DSGVO Meldefrist Datenpanne",
      documents: GOLDEN_RETRIEVAL_CORPUS,
      topK: 2,
    });
    expect(res.citations[0]?.docId).toBe("doc-privacy");
    expect(res.uiPresentation.hasGroundedCitations).toBe(true);
    expect(res.telemetry.event).toBe("ai_rag_query_completed");
    expect(res.evidenceSha256).toHaveLength(64);

    const db = testDatabase();
    const app = buildApp(db, "test-key");
    const httpRes = await app.inject({
      method: "POST",
      url: "/ai/rag/query",
      headers: { "x-api-key": "test-key" },
      payload: { provider: "azure-ai", query: "Kündigung", documents: GOLDEN_RETRIEVAL_CORPUS, topK: 2 },
    });
    expect(httpRes.statusCode).toBe(200);
    expect(httpRes.json().citations[0].docId).toBe("doc-termination");
    const evalHttp = await app.inject({
      method: "POST",
      url: "/ai/rag/evaluate",
      headers: { "x-api-key": "test-key" },
      payload: { documents: GOLDEN_RETRIEVAL_CORPUS, topK: 2 },
    });
    expect(evalHttp.statusCode).toBe(200);
    expect(evalHttp.json().afterPassed).toBe(12);
    await db.close();
  });

  it("rejects empty inputs cleanly with ValidationError", async () => {
    await expect(runProviderRagQuery({ provider: "vertex-ai", query: "   ", documents: GOLDEN_RETRIEVAL_CORPUS })).rejects.toThrow(ValidationError);
    await expect(runProviderRagQuery({ provider: "langchain", query: "audit", documents: [] })).rejects.toThrow(ValidationError);
    await expect(evaluateProviderRagSuite(GOLDEN_RETRIEVAL_CORPUS, [])).rejects.toThrow(ValidationError);
  });

  it("rejects malformed provider, topK, and negative cost budget", async () => {
    await expect(runProviderRagQuery({ provider: "bad-llm" as AiProvider, query: "sla", documents: GOLDEN_RETRIEVAL_CORPUS })).rejects.toThrow(ValidationError);
    await expect(runProviderRagQuery({ provider: "openai", query: "sla", documents: GOLDEN_RETRIEVAL_CORPUS, topK: 99 })).rejects.toThrow(ValidationError);
    await expect(runProviderRagQuery({ provider: "openai", query: "sla", documents: GOLDEN_RETRIEVAL_CORPUS, maxCostUsd: -1 })).rejects.toThrow(ValidationError);
  });

  it("enforces boundary maxCostUsd SLO exactly", async () => {
    const ok = await runProviderRagQuery({
      provider: "vertex-ai",
      query: "audit",
      documents: GOLDEN_RETRIEVAL_CORPUS,
      topK: 2,
      maxCostUsd: 0.0016,
    });
    expect(ok.telemetry.costUsd).toBe(0.0016);
    await expect(runProviderRagQuery({
      provider: "vertex-ai",
      query: "audit",
      documents: GOLDEN_RETRIEVAL_CORPUS,
      topK: 2,
      maxCostUsd: 0.0015,
    })).rejects.toThrow(ValidationError);
  });

  it("propagates provider adapter timeout, bad response, and rejects hallucinated citations", async () => {
    await expect(runProviderRagQuery({
      provider: "vertex-ai",
      query: "audit",
      documents: GOLDEN_RETRIEVAL_CORPUS,
      adapter: async () => { throw new Error("Vertex AI 504 timeout"); },
    })).rejects.toThrow(ProviderAdapterError);

    await expect(runProviderRagQuery({
      provider: "azure-ai",
      query: "audit",
      documents: GOLDEN_RETRIEVAL_CORPUS,
      adapter: () => ({ answer: "", model: "x", citedDocIds: [], costUsd: 0.001, latencyMs: 10 }),
    })).rejects.toThrow(ProviderAdapterError);

    await expect(runProviderRagQuery({
      provider: "openai",
      query: "audit",
      documents: GOLDEN_RETRIEVAL_CORPUS,
      adapter: () => ({ answer: "ok", model: "gpt-test", citedDocIds: ["doc-invented"], costUsd: 0.001, latencyMs: 10 }),
    })).rejects.toThrow(ValidationError);
  });

  it("preserves corpus order-invariant evidence hash and citation soundness invariant", async () => {
    const reversed = [...GOLDEN_RETRIEVAL_CORPUS].reverse();
    const r1 = await runProviderRagQuery({ provider: "langchain", query: "Verschlüsselung", documents: GOLDEN_RETRIEVAL_CORPUS, topK: 2 });
    const r2 = await runProviderRagQuery({ provider: "langchain", query: "Verschlüsselung", documents: reversed, topK: 2 });
    expect(r1.evidenceSha256).toBe(r2.evidenceSha256);
    const retrievedIds = new Set(r1.hits.map((h) => h.docId));
    expect(r1.citations.every((c) => retrievedIds.has(c.docId))).toBe(true);
  });

  it("improves judged 12-query multilingual recall@2 and MRR over unexpanded baseline", async () => {
    const report = await evaluateProviderRagSuite(GOLDEN_RETRIEVAL_CORPUS);
    expect(report.totalCases).toBe(12);
    expect(report.afterPassed).toBe(12);
    expect(report.afterRecallAtK).toBe(1);
    expect(report.afterMrr).toBeGreaterThan(report.beforeMrr);
    expect(report.afterPassed).toBeGreaterThan(report.beforePassed);
  });
});

import { readFileSync } from "node:fs";
import { newDb } from "pg-mem";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { Database } from "../src/db.js";
import { ValidationError } from "../src/service.js";
import {
  GOLDEN_RETRIEVAL_CORPUS,
  GOLDEN_RETRIEVAL_EVAL_CASES,
  evaluatePromptRetrieval,
  hybridRetrieve,
} from "../src/retrieval-eval.js";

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

describe("hybrid semantic retrieval and prompt evaluation harness", () => {
  it("1. Normal case: outperforms keyword-only baseline on golden corpus and serves Fastify endpoints", async () => {
    const evalOut = await evaluatePromptRetrieval({
      promptVersion: "v2-hybrid-context",
      documents: GOLDEN_RETRIEVAL_CORPUS,
      cases: GOLDEN_RETRIEVAL_EVAL_CASES,
      topK: 2,
    });
    expect(evalOut.totalCases).toBe(10);
    expect(evalOut.baselineRecallAtK).toBeLessThan(evalOut.recallAtK);
    expect(evalOut.recallAtK).toBe(1.0);
    expect(evalOut.mrr).toBeGreaterThan(evalOut.baselineMrr);

    const app = buildApp(testDatabase(), "secret");
    const searchRes = await app.inject({
      method: "POST", url: "/retrieval/search", headers: { "x-api-key": "secret" },
      payload: { documents: GOLDEN_RETRIEVAL_CORPUS, query: "ending the contract early without fault", topK: 2 },
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().hits[0].docId).toBe("doc-termination");

    const evalRes = await app.inject({
      method: "POST", url: "/retrieval/evaluate", headers: { "x-api-key": "secret" },
      payload: { promptVersion: "v2-hybrid-context", documents: GOLDEN_RETRIEVAL_CORPUS, cases: GOLDEN_RETRIEVAL_EVAL_CASES, topK: 2 },
    });
    expect(evalRes.statusCode).toBe(200);
    expect(evalRes.json().recallAtK).toBe(1.0);
    await app.close();
  });

  it("2. Empty input: rejects empty documents, empty query, empty cases, and blank promptVersion", async () => {
    expect(() => hybridRetrieve([], "retention policy")).toThrow(ValidationError);
    expect(() => hybridRetrieve(GOLDEN_RETRIEVAL_CORPUS, "   ")).toThrow(ValidationError);
    await expect(evaluatePromptRetrieval({ promptVersion: " ", documents: GOLDEN_RETRIEVAL_CORPUS, cases: GOLDEN_RETRIEVAL_EVAL_CASES })).rejects.toThrow(ValidationError);
    await expect(evaluatePromptRetrieval({ promptVersion: "v1", documents: GOLDEN_RETRIEVAL_CORPUS, cases: [] })).rejects.toThrow(ValidationError);
  });

  it("3. Malformed input: rejects duplicate docIds, empty expectedDocIds, and zero combined weights", async () => {
    const dupDocs = [GOLDEN_RETRIEVAL_CORPUS[0], GOLDEN_RETRIEVAL_CORPUS[0]];
    expect(() => hybridRetrieve(dupDocs, "sla outage")).toThrow(/duplicate docId/);
    expect(() => hybridRetrieve(GOLDEN_RETRIEVAL_CORPUS, "sla outage", { lexicalWeight: 0, semanticWeight: 0 })).toThrow(/positive/);
    await expect(evaluatePromptRetrieval({
      promptVersion: "v1", documents: GOLDEN_RETRIEVAL_CORPUS,
      cases: [{ caseId: "bad", query: "privacy", expectedDocIds: [] }],
    })).rejects.toThrow(/expectedDocIds/);
  });

  it("4. Boundary values: accepts topK 1 and 50, rejects 0 and 51", () => {
    expect(hybridRetrieve(GOLDEN_RETRIEVAL_CORPUS, "invoice", { topK: 1 })).toHaveLength(1);
    expect(hybridRetrieve(GOLDEN_RETRIEVAL_CORPUS, "invoice", { topK: 50 }).length).toBeLessThanOrEqual(50);
    expect(() => hybridRetrieve(GOLDEN_RETRIEVAL_CORPUS, "invoice", { topK: 0 })).toThrow(/topK/);
    expect(() => hybridRetrieve(GOLDEN_RETRIEVAL_CORPUS, "invoice", { topK: 51 })).toThrow(/topK/);
  });

  it("5. Dependency failure: surfaces clear ValidationError when custom retriever fails or times out", async () => {
    await expect(evaluatePromptRetrieval({
      promptVersion: "v2",
      documents: GOLDEN_RETRIEVAL_CORPUS,
      cases: GOLDEN_RETRIEVAL_EVAL_CASES.slice(0, 2),
      retriever: async () => { throw new Error("vector store timeout after 500ms"); },
    })).rejects.toThrow(/retriever failed.*vector store timeout/);
  });

  it("6. Property invariants: descending bounded scores, idempotent digest, and recall conservation", async () => {
    const hits = hybridRetrieve(GOLDEN_RETRIEVAL_CORPUS, "data encryption breach reporting", { topK: 5 });
    for (let i = 0; i < hits.length; i++) {
      expect(hits[i].hybridScore).toBeGreaterThanOrEqual(0);
      expect(hits[i].hybridScore).toBeLessThanOrEqual(1);
      if (i > 0) expect(hits[i - 1].hybridScore).toBeGreaterThanOrEqual(hits[i].hybridScore);
    }
    const r1 = await evaluatePromptRetrieval({ promptVersion: "v2", documents: GOLDEN_RETRIEVAL_CORPUS, cases: GOLDEN_RETRIEVAL_EVAL_CASES, topK: 2 });
    const r2 = await evaluatePromptRetrieval({ promptVersion: "v2", documents: GOLDEN_RETRIEVAL_CORPUS, cases: GOLDEN_RETRIEVAL_EVAL_CASES, topK: 2 });
    expect(r1.digestSha256).toBe(r2.digestSha256);
    expect(r1.passedCases).toBeLessThanOrEqual(r1.totalCases);
  });
});

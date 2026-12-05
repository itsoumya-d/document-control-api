import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { newDb } from "pg-mem";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { Database } from "../src/db.js";
import {
  VerifyRepairConfigError,
  VerifyRepairValidationError,
  evaluateVerifyRepairFixture,
  loadRubric,
  runVerifyRepairLoop,
  verifyDocument,
  type DocumentControlOutput,
} from "../src/verify-repair.js";

const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");
const tempDirs: string[] = [];

function testDatabase(): Database {
  const mem = newDb();
  mem.public.none(schema);
  const pool = new (mem.adapters.createPg()).Pool();
  return {
    async query(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows;
    },
    async close() { await pool.end(); },
  };
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("verify-and-repair loop", () => {
  it("repairs broken mechanical fixture above rubric threshold", () => {
    const content = "Master agreement text v1";
    const broken: DocumentControlOutput = {
      document_number: " doc 042 ",
      title: "Master Services Agreement",
      status: " Draft ",
      current_version: 0,
      retention_until: "2033/12/31",
      content,
      content_sha256: createHash("sha256").update(content).digest("hex").toUpperCase(),
    };
    const initial = verifyDocument(broken);
    expect(initial.score).toBeLessThan(80);
    expect(initial.passed).toBe(false);

    const dir = mkdtempSync(path.join(tmpdir(), "dc-ledger-"));
    tempDirs.push(dir);
    const ledgerPath = path.join(dir, "ledger.jsonl");
    const result = runVerifyRepairLoop(broken, { ledgerPath });
    expect(result.finalVerification.score).toBe(100);
    expect(result.finalVerification.passed).toBe(true);
    expect(result.needsHumanReview).toBe(false);
    expect(result.repaired.document_number).toBe("DOC-042");
    expect(result.repaired.status).toBe("draft");
    expect(result.repaired.current_version).toBe(1);
    expect(result.repaired.retention_until).toBe("2033-12-31");
    expect(result.ledgerLines.length).toBeGreaterThanOrEqual(1);
    expect(readFileSync(ledgerPath, "utf8").trim().split("\n").length).toBe(result.ledgerLines.length);
  });

  it("reports non-mechanical fault for human review without guessing", () => {
    const semanticFault: DocumentControlOutput = {
      document_number: "",
      title: "",
      status: "custom_pending_state",
      current_version: 1,
      retention_until: "2033-12-31",
    };
    const result = runVerifyRepairLoop(semanticFault);
    expect(result.finalVerification.passed).toBe(false);
    expect(result.needsHumanReview).toBe(true);
    expect(result.repaired.title).toBe("");
    expect(result.repaired.document_number).toBe("");
    expect(result.repaired.status).toBe("custom_pending_state");
    expect(result.humanFaults.length).toBeGreaterThanOrEqual(3);
  });

  it("handles empty input object safely", () => {
    const result = runVerifyRepairLoop({});
    expect(result.finalVerification.passed).toBe(false);
    expect(result.needsHumanReview).toBe(true);
    expect(result.finalVerification.score).toBeLessThan(80);
  });

  it("rejects malformed non-object record input", () => {
    expect(() => verifyDocument("not-an-object" as unknown as DocumentControlOutput)).toThrow(VerifyRepairValidationError);
  });

  it("respects rubric threshold boundary 79 vs 80", () => {
    const rubric = loadRubric();
    const content = "Boundary body";
    const sha = createHash("sha256").update(content).digest("hex");
    const score80 = verifyDocument({ document_number: "", title: "Valid", status: "draft", current_version: 1, retention_until: "2033-12-31", content, content_sha256: sha }, rubric);
    expect(score80.score).toBe(80);
    expect(score80.passed).toBe(true);

    const score75 = verifyDocument({ document_number: "DOC-1", title: "", status: "draft", current_version: 1, retention_until: "2033-12-31" }, rubric);
    expect(score75.score).toBe(75);
    expect(score75.passed).toBe(false);
  });

  it("raises clear error when rubric file is missing", () => {
    expect(() => loadRubric("/nonexistent/missing_rubric.json")).toThrow(VerifyRepairConfigError);
  });

  it("enforces max 3 repair rounds ledger invariant", () => {
    const mixed: DocumentControlOutput = { document_number: " doc 9 ", title: "", status: " Draft ", current_version: 0, retention_until: "2033/12/31" };
    const result = runVerifyRepairLoop(mixed, { maxRounds: 3 });
    expect(result.roundsUsed).toBeGreaterThanOrEqual(1);
    expect(result.roundsUsed).toBeLessThanOrEqual(3);
    expect(result.ledgerLines.length).toBe(result.roundsUsed);
    expect(result.ledgerLines.every((line) => JSON.parse(line).round >= 1)).toBe(true);
  });

  it("exposes Fastify /documents/verify and /documents/repair-loop routes and eval passes", async () => {
    const app = buildApp(testDatabase(), "test-key");
    expect((await app.inject({ method: "POST", url: "/documents/verify", payload: {} })).statusCode).toBe(401);
    const bad = await app.inject({ method: "POST", url: "/documents/repair-loop", headers: { "x-api-key": "test-key" }, payload: { record: "bad" } });
    expect(bad.statusCode).toBe(422);

    const ok = await app.inject({
      method: "POST",
      url: "/documents/repair-loop",
      headers: { "x-api-key": "test-key" },
      payload: { record: { document_number: " doc 5 ", title: "NDA", status: "draft", current_version: 0, retention_until: "2033/12/31", content: "nda" } },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().finalVerification.score).toBe(100);
    const evalSummary = evaluateVerifyRepairFixture();
    expect(evalSummary.rawPassing).toBeLessThan(evalSummary.total);
    expect(evalSummary.expectedMatched).toBe(evalSummary.total);
  });
});

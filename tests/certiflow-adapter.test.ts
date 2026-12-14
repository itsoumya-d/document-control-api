import { describe, it, expect } from "vitest";
import path from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  CertiflowTransportError,
  evaluateCertiflowAdapterSuite,
  loadCertiflowRulePack,
  verifyDocumentWithCertiflow,
} from "../integrations/certiflow-ai/adapter.js";
import { ValidationError } from "../src/service.js";
import { runCertiflowExample } from "../integrations/certiflow-ai/example.js";

const FIXTURE_PACKS = path.resolve(process.cwd(), "integrations/certiflow-ai/fixtures/packs");
const EVAL_PATH = path.resolve(process.cwd(), "data/certiflow_adapter_eval.json");
const BASE_PACKET = {
  documentId: "DOC-2026-001",
  country: "in",
  controlId: "IN-CERTIN-DIR2022-LOGS",
  controlName: "CERT-In 180-day Log Retention",
  approved: true,
  citationsCount: 2,
  contentHashSha256: "a".repeat(64),
};

function okFetch(): typeof fetch {
  return (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { controlId?: string; controlName?: string };
    return new Response(
      JSON.stringify({ controlId: body.controlId, controlName: body.controlName, verificationMethod: "demo", status: "pass" }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;
}

describe("certiflow-ai public adapter integration", () => {
  it("normal_end_to_end_verification_and_example", async () => {
    const receipt = await verifyDocumentWithCertiflow(BASE_PACKET, { baseUrl: "http://127.0.0.1:3000", packsDir: FIXTURE_PACKS, timeoutMs: 500 }, okFetch());
    expect(receipt.verified).toBe(true);
    expect(receipt.verificationMethod).toBe("demo");
    expect(receipt.ruleSourceUrl).toContain("cert-in.org.in");

    const exampleOut = await runCertiflowExample();
    expect(exampleOut.evalSummary.afterScore).toBe(1);
    expect(exampleOut.receipt.verified).toBe(true);
  });

  it("empty_and_malformed_inputs_rejected", async () => {
    await expect(
      verifyDocumentWithCertiflow({ ...BASE_PACKET, documentId: " " }, { baseUrl: "http://127.0.0.1:3000", packsDir: FIXTURE_PACKS }, okFetch())
    ).rejects.toThrow(ValidationError);

    const tmp = mkdtempSync(path.join(tmpdir(), "cf-bad-"));
    try {
      mkdirSync(path.join(tmp, "in"), { recursive: true });
      writeFileSync(path.join(tmp, "in/rules.json"), "{bad-json");
      await expect(loadCertiflowRulePack(tmp, "in")).rejects.toThrow(ValidationError);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("boundary_country_and_approval_gates", async () => {
    await expect(loadCertiflowRulePack(FIXTURE_PACKS, "zz")).rejects.toThrow(ValidationError);
    const unapproved = await verifyDocumentWithCertiflow({ ...BASE_PACKET, approved: false }, { baseUrl: "http://127.0.0.1:3000", packsDir: FIXTURE_PACKS }, okFetch());
    expect(unapproved.verified).toBe(false);
    expect(unapproved.blockedReason).toBe("document_not_approved");

    const noCite = await verifyDocumentWithCertiflow({ ...BASE_PACKET, citationsCount: 0 }, { baseUrl: "http://127.0.0.1:3000", packsDir: FIXTURE_PACKS }, okFetch());
    expect(noCite.verified).toBe(false);
    expect(noCite.blockedReason).toBe("missing_citations");
  });

  it("dependency_timeout_and_upstream_error", async () => {
    const failingFetch = (async () => new Response("upstream failure", { status: 502 })) as typeof fetch;
    await expect(
      verifyDocumentWithCertiflow(BASE_PACKET, { baseUrl: "http://127.0.0.1:3000", packsDir: FIXTURE_PACKS }, failingFetch)
    ).rejects.toThrow(CertiflowTransportError);

    const slowFetch = ((_u, init) => new Promise((_res, rej) => { init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))); })) as typeof fetch;
    await expect(
      verifyDocumentWithCertiflow(BASE_PACKET, { baseUrl: "http://127.0.0.1:3000", packsDir: FIXTURE_PACKS, timeoutMs: 10 }, slowFetch)
    ).rejects.toThrow(CertiflowTransportError);
  });

  it("property_deterministic_receipt_digest", async () => {
    const r1 = await verifyDocumentWithCertiflow(BASE_PACKET, { baseUrl: "http://127.0.0.1:3000", packsDir: FIXTURE_PACKS }, okFetch());
    const r2 = await verifyDocumentWithCertiflow(BASE_PACKET, { baseUrl: "http://127.0.0.1:3000", packsDir: FIXTURE_PACKS }, okFetch());
    expect(r1.receiptSha256).toHaveLength(64);
    expect(r1.receiptSha256).toBe(r2.receiptSha256);
  });

  it("eval_improvement_12_cases", async () => {
    const summary = await evaluateCertiflowAdapterSuite(EVAL_PATH, FIXTURE_PACKS);
    expect(summary.total).toBe(12);
    expect(summary.beforeScore).toBe(0.5);
    expect(summary.afterScore).toBe(1);
    expect(summary.afterScore).toBeGreaterThan(summary.beforeScore);
  });
});

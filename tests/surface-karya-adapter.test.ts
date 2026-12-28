import { describe, expect, it } from "vitest";
import { ValidationError } from "../src/service.js";
import {
  SurfaceKaryaTransportError,
  verifyDocumentSurfaceWithKarya,
  type DocumentSurfacePacket,
  type SurfaceKaryaCliRunner,
} from "../integrations/surface-karya/adapter.js";
import { runSurfaceKaryaExample } from "../integrations/surface-karya/example.js";

const pkt = (overrides: Partial<DocumentSurfacePacket> = {}): DocumentSurfacePacket => ({
  documentId: "DOC-100",
  title: "Signed Compliance Notice",
  approved: true,
  citationsCount: 2,
  contentHashSha256: "b".repeat(64),
  componentType: "card",
  confidenceScore: 0.91,
  props: { section: "audit", version: 1 },
  ...overrides,
});

const okRunner: SurfaceKaryaCliRunner = async () => ({
  exitCode: 0,
  stdout: JSON.stringify({ passed: true, score: 100 }),
  stderr: "",
});

const policyFailRunner: SurfaceKaryaCliRunner = async (args) =>
  args[0] === "repair"
    ? { exitCode: 0, stdout: JSON.stringify({ passed: true, final_score: 100 }), stderr: "" }
    : { exitCode: 1, stdout: JSON.stringify({ passed: false, score: 20 }), stderr: "" };

describe("surface-karya integration adapter", () => {
  it("verifies an approved cited document surface and runs fixture example", async () => {
    const receipt = await verifyDocumentSurfaceWithKarya(pkt(), {}, okRunner);
    expect(receipt).toMatchObject({ documentId: "DOC-100", verified: true, repaired: false, passed: true, score: 100 });
    expect(receipt.receiptSha256).toMatch(/^[0-9a-f]{64}$/);
    const ex = (await runSurfaceKaryaExample()) as { passed: boolean; receiptSha256: string };
    expect(ex.passed).toBe(true);
    expect(ex.receiptSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects empty identifiers and blank titles", async () => {
    await expect(verifyDocumentSurfaceWithKarya(pkt({ documentId: "  " }), {}, okRunner)).rejects.toThrow(ValidationError);
    await expect(verifyDocumentSurfaceWithKarya(pkt({ title: "" }), {}, okRunner)).rejects.toThrow(ValidationError);
  });

  it("rejects malformed hash, confidence, citations, and non-JSON CLI output", async () => {
    await expect(verifyDocumentSurfaceWithKarya(pkt({ contentHashSha256: "xyz" }), {}, okRunner)).rejects.toThrow(ValidationError);
    await expect(verifyDocumentSurfaceWithKarya(pkt({ confidenceScore: 1.5 }), {}, okRunner)).rejects.toThrow(ValidationError);
    await expect(verifyDocumentSurfaceWithKarya(pkt({ citationsCount: -1 }), {}, okRunner)).rejects.toThrow(ValidationError);
    await expect(verifyDocumentSurfaceWithKarya(pkt(), {}, async () => ({ exitCode: 0, stdout: "not-json", stderr: "" })))
      .rejects.toThrow(SurfaceKaryaTransportError);
  });

  it("blocks unapproved or uncited documents locally without invoking CLI", async () => {
    let called = 0;
    const spy: SurfaceKaryaCliRunner = async () => { called += 1; return okRunner(["verify"], {}); };
    expect((await verifyDocumentSurfaceWithKarya(pkt({ approved: false }), {}, spy)).blockedReason).toBe("DOCUMENT_NOT_APPROVED");
    expect((await verifyDocumentSurfaceWithKarya(pkt({ citationsCount: 0 }), {}, spy)).blockedReason).toBe("MISSING_CITATIONS");
    expect(called).toBe(0);
  });

  it("wraps CLI timeout/spawn errors and supports repair when enabled", async () => {
    await expect(verifyDocumentSurfaceWithKarya(pkt(), {}, async () => {
      throw new SurfaceKaryaTransportError("surface-karya CLI timed out");
    })).rejects.toThrow(SurfaceKaryaTransportError);
    const repaired = await verifyDocumentSurfaceWithKarya(pkt(), { allowRepair: true }, policyFailRunner);
    expect(repaired).toMatchObject({ verified: true, repaired: true, score: 100, passed: true });
  });

  it("produces identical receiptSha256 regardless of props key ordering", async () => {
    const r1 = await verifyDocumentSurfaceWithKarya(pkt({ props: { a: 1, b: 2 } }), {}, okRunner);
    const r2 = await verifyDocumentSurfaceWithKarya(pkt({ props: { b: 2, a: 1 } }), {}, okRunner);
    expect(r1.receiptSha256).toBe(r2.receiptSha256);
  });

  it("scores 10/10 on fixed fixture suite vs 4/10 un-gated pass-through", async () => {
    const cases: Array<{ p: DocumentSurfacePacket; badCli: boolean; allowRepair?: boolean; expectPass: boolean }> = [
      { p: pkt({ documentId: "C1" }), badCli: false, expectPass: true },
      { p: pkt({ documentId: "C2", citationsCount: 5 }), badCli: false, expectPass: true },
      { p: pkt({ documentId: "C3", confidenceScore: 1.0 }), badCli: false, expectPass: true },
      { p: pkt({ documentId: "C4" }), badCli: true, allowRepair: true, expectPass: true },
      { p: pkt({ documentId: "C5", approved: false }), badCli: false, expectPass: false },
      { p: pkt({ documentId: "C6", citationsCount: 0 }), badCli: false, expectPass: false },
      { p: pkt({ documentId: "C7", approved: false, citationsCount: 0 }), badCli: false, expectPass: false },
      { p: pkt({ documentId: "C8" }), badCli: true, expectPass: false },
      { p: pkt({ documentId: "C9", approved: false }), badCli: true, allowRepair: true, expectPass: false },
      { p: pkt({ documentId: "C10", citationsCount: 0 }), badCli: true, allowRepair: true, expectPass: false },
    ];
    let naiveOk = 0;
    let adapterOk = 0;
    for (const c of cases) {
      if (true === c.expectPass) naiveOk += 1;
      const res = await verifyDocumentSurfaceWithKarya(c.p, { allowRepair: c.allowRepair }, c.badCli ? policyFailRunner : okRunner);
      if (res.passed === c.expectPass) adapterOk += 1;
    }
    console.info(`surface-karya eval: naive=${naiveOk}/${cases.length} -> adapter=${adapterOk}/${cases.length}`);
    expect(naiveOk).toBe(4);
    expect(adapterOk).toBe(10);
  });
});

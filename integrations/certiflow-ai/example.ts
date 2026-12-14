import path from "node:path";
import { evaluateCertiflowAdapterSuite, verifyDocumentWithCertiflow, type CertiflowReceipt, type AdapterEvalSummary } from "./adapter.js";

export async function runCertiflowExample(): Promise<{ receipt: CertiflowReceipt; evalSummary: AdapterEvalSummary }> {
  const root = process.cwd();
  const packsDir = path.resolve(root, "integrations/certiflow-ai/fixtures/packs");
  const evalPath = path.resolve(root, "data/certiflow_adapter_eval.json");

  const stubFetch = (async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as { controlId?: string };
    return new Response(
      JSON.stringify({ controlId: req.controlId, verificationMethod: "demo", status: "pass" }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const receipt = await verifyDocumentWithCertiflow(
    {
      documentId: "DOC-2026-FIXTURE",
      country: "in",
      controlId: "IN-CERTIN-DIR2022-LOGS",
      controlName: "CERT-In 180-day Audit Retention",
      approved: true,
      citationsCount: 2,
      contentHashSha256: "a".repeat(64),
    },
    { baseUrl: "http://127.0.0.1:3000", packsDir, timeoutMs: 500 },
    stubFetch
  );
  const evalSummary = await evaluateCertiflowAdapterSuite(evalPath, packsDir);
  return { receipt, evalSummary };
}

if (process.argv[1] && process.argv[1].endsWith("example.ts")) {
  const result = await runCertiflowExample();
  console.log(JSON.stringify(result, null, 2));
}

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ValidationError } from "../../src/service.js";

export class CertiflowTransportError extends Error {
  constructor(message: string) { super(message); this.name = "CertiflowTransportError"; }
}

export interface CertiflowRule { id: string; jurisdiction: string; what_it_decides: string; values: Record<string, unknown>; source_url: string; checked_on: string; }
export interface DocumentEvidencePacket { documentId: string; country: string; controlId: string; controlName: string; approved: boolean; citationsCount: number; contentHashSha256: string; workflowType?: string; }
export interface CertiflowAdapterConfig { baseUrl: string; packsDir: string; timeoutMs?: number; }
export interface CertiflowReceipt { documentId: string; controlId: string; country: string; verified: boolean; verificationMethod: string; ruleSourceUrl?: string; blockedReason?: string; receiptSha256: string; }
export interface AdapterEvalCase { caseId: string; documentId: string; country: string; controlId: string; controlName: string; approved: boolean; citationsCount: number; upstreamStatus: "pass" | "fail"; expectedVerified: boolean; }
export interface AdapterEvalSummary { total: number; naiveCorrect: number; adapterCorrect: number; beforeScore: number; afterScore: number; }

const COUNTRY_RE = /^[a-z]{2}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

function stableDigest(input: Record<string, unknown>): string {
  const ordered = Object.keys(input).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(input[k])}`);
  return createHash("sha256").update(`{${ordered.join(",")}}`).digest("hex");
}

function validatePacket(packet: DocumentEvidencePacket, config: CertiflowAdapterConfig): string {
  if (!packet.documentId.trim() || !packet.controlId.trim() || !packet.controlName.trim()) {
    throw new ValidationError("documentId, controlId, and controlName must be non-empty");
  }
  if (!SHA_RE.test(packet.contentHashSha256)) throw new ValidationError("contentHashSha256 must be a 64-char hex digest");
  if (!Number.isInteger(packet.citationsCount) || packet.citationsCount < 0) throw new ValidationError("citationsCount must be a non-negative integer");
  let parsed: URL;
  try { parsed = new URL(config.baseUrl); } catch { throw new ValidationError(`invalid certiflow baseUrl: ${config.baseUrl}`); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new ValidationError("certiflow baseUrl must use http or https");
  if (config.timeoutMs !== undefined && config.timeoutMs <= 0) throw new ValidationError("timeoutMs must be positive");
  return config.baseUrl.replace(/\/$/, "");
}

/** Load and validate a country rule pack from certiflow-ai's public packs/<country>/rules.json layout. */
export async function loadCertiflowRulePack(packsDir: string, country: string): Promise<CertiflowRule[]> {
  const code = country.trim().toLowerCase();
  if (!COUNTRY_RE.test(code)) throw new ValidationError(`invalid country code: ${country}`);
  let raw: string;
  try { raw = await readFile(path.join(packsDir, code, "rules.json"), "utf-8"); }
  catch (err) { throw new ValidationError(`rule pack not found for country '${code}': ${(err as Error).message}`); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new ValidationError(`malformed JSON in rule pack for '${code}'`); }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new ValidationError(`rule pack for '${code}' must be a non-empty array`);
  return parsed as CertiflowRule[];
}

/** Verify an approved, cited document packet against certiflow-ai's public /api/verify and rule pack. */
export async function verifyDocumentWithCertiflow(
  packet: DocumentEvidencePacket,
  config: CertiflowAdapterConfig,
  fetchFn: typeof fetch = fetch
): Promise<CertiflowReceipt> {
  const baseUrl = validatePacket(packet, config);
  const block = (reason: string): CertiflowReceipt => ({
    documentId: packet.documentId.trim(),
    controlId: packet.controlId.trim(),
    country: packet.country.trim().toLowerCase(),
    verified: false,
    verificationMethod: "preflight-gate",
    blockedReason: reason,
    receiptSha256: stableDigest({ documentId: packet.documentId.trim(), controlId: packet.controlId.trim(), reason }),
  });

  if (!packet.approved) return block("document_not_approved");
  if (packet.citationsCount < 1) return block("missing_citations");

  let rules: CertiflowRule[];
  try { rules = await loadCertiflowRulePack(config.packsDir, packet.country); } catch { return block("unsupported_country_pack"); }
  const matched = rules.find((r) => r.id === packet.controlId.trim());
  if (!matched) return block("unknown_control_id");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 2000);
  try {
    const res = await fetchFn(`${baseUrl}/api/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        controlId: matched.id,
        controlName: packet.controlName.trim(),
        workflowType: packet.workflowType,
        configData: { documentId: packet.documentId, contentHashSha256: packet.contentHashSha256, citationsCount: packet.citationsCount, ruleSourceUrl: matched.source_url },
      }),
    });
    if (!res.ok) throw new CertiflowTransportError(`certiflow /api/verify returned HTTP ${res.status}`);
    const body = (await res.json()) as { status?: string; verificationMethod?: string };
    const passed = body.status === "pass";
    return {
      documentId: packet.documentId.trim(),
      controlId: matched.id,
      country: packet.country.trim().toLowerCase(),
      verified: passed,
      verificationMethod: body.verificationMethod ?? "unknown",
      ruleSourceUrl: matched.source_url,
      ...(passed ? {} : { blockedReason: "upstream_verification_failed" }),
      receiptSha256: stableDigest({ documentId: packet.documentId.trim(), controlId: matched.id, status: body.status ?? "unknown", source: matched.source_url }),
    };
  } catch (err) {
    if (err instanceof CertiflowTransportError) throw err;
    throw new CertiflowTransportError(`certiflow request failed: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Measure naive unchecked dispatch vs verifyDocumentWithCertiflow on a 12-case eval file. */
export async function evaluateCertiflowAdapterSuite(evalPath: string, packsDir: string): Promise<AdapterEvalSummary> {
  const cases = JSON.parse(await readFile(evalPath, "utf-8")) as AdapterEvalCase[];
  if (!Array.isArray(cases) || cases.length === 0) throw new ValidationError("eval cases file must be non-empty");
  let naiveCorrect = 0;
  let adapterCorrect = 0;
  for (const c of cases) {
    if ((c.upstreamStatus === "pass") === c.expectedVerified) naiveCorrect += 1;
    const mockFetch = (async () => new Response(JSON.stringify({ status: c.upstreamStatus, verificationMethod: "demo" }), { status: 200 })) as typeof fetch;
    const receipt = await verifyDocumentWithCertiflow(
      { documentId: c.documentId, country: c.country, controlId: c.controlId, controlName: c.controlName, approved: c.approved, citationsCount: c.citationsCount, contentHashSha256: "a".repeat(64) },
      { baseUrl: "http://127.0.0.1:3000", packsDir },
      mockFetch
    );
    if (receipt.verified === c.expectedVerified) adapterCorrect += 1;
  }
  return { total: cases.length, naiveCorrect, adapterCorrect, beforeScore: Number((naiveCorrect / cases.length).toFixed(4)), afterScore: Number((adapterCorrect / cases.length).toFixed(4)) };
}

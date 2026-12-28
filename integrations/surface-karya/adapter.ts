import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ValidationError } from "../../src/service.js";

const execFileAsync = promisify(execFile);

export class SurfaceKaryaTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SurfaceKaryaTransportError";
  }
}

export interface DocumentSurfacePacket {
  documentId: string;
  title: string;
  approved: boolean;
  citationsCount: number;
  contentHashSha256: string;
  componentType: string;
  confidenceScore: number;
  props: Record<string, unknown>;
}

export interface SurfaceKaryaConfig {
  pythonBin?: string;
  surfaceKaryaDir?: string;
  timeoutMs?: number;
  allowRepair?: boolean;
}

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SurfaceKaryaCliRunner = (
  args: string[],
  config: SurfaceKaryaConfig,
) => Promise<CliResult>;

export interface SurfaceVerificationReceipt {
  documentId: string;
  verified: boolean;
  repaired: boolean;
  score: number;
  passed: boolean;
  blockedReason?: string;
  receiptSha256: string;
}

const SHA_RE = /^[0-9a-f]{64}$/;

function stableJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableJson).join(",")}]`;
  const obj = val as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

function sealReceipt(payload: Record<string, unknown>): string {
  return createHash("sha256").update(stableJson(payload)).digest("hex");
}

function validatePacket(packet: DocumentSurfacePacket, config: SurfaceKaryaConfig): void {
  if (!packet || typeof packet !== "object") throw new ValidationError("packet must be an object");
  if (!packet.documentId.trim() || !packet.title.trim() || !packet.componentType.trim()) {
    throw new ValidationError("documentId, title, and componentType must be non-empty");
  }
  if (!SHA_RE.test(packet.contentHashSha256)) {
    throw new ValidationError("contentHashSha256 must be a 64-char lowercase hex digest");
  }
  if (!Number.isInteger(packet.citationsCount) || packet.citationsCount < 0) {
    throw new ValidationError("citationsCount must be a non-negative integer");
  }
  if (!Number.isFinite(packet.confidenceScore) || packet.confidenceScore < 0 || packet.confidenceScore > 1) {
    throw new ValidationError("confidenceScore must be within [0, 1]");
  }
  if (!packet.props || typeof packet.props !== "object" || Array.isArray(packet.props)) {
    throw new ValidationError("props must be a plain object");
  }
  if (config.timeoutMs !== undefined && (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0)) {
    throw new ValidationError("timeoutMs must be a positive finite number");
  }
}

export function buildSurfacePayload(packet: DocumentSurfacePacket): Record<string, unknown> {
  return {
    surface_id: packet.documentId.trim(),
    component_type: packet.componentType.trim(),
    title: packet.title.trim(),
    confidence_score: packet.confidenceScore,
    props: { ...packet.props, content_hash: packet.contentHashSha256, citations: packet.citationsCount },
  };
}

export const defaultCliRunner: SurfaceKaryaCliRunner = async (args, config) => {
  const pythonBin = config.pythonBin ?? "python3";
  const env = config.surfaceKaryaDir
    ? { ...process.env, PYTHONPATH: [config.surfaceKaryaDir, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) }
    : process.env;
  try {
    const { stdout, stderr } = await execFileAsync(pythonBin, ["-m", "surface_karya.cli", ...args], {
      timeout: config.timeoutMs ?? 5000,
      env,
      maxBuffer: 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean; message?: string };
    if (typeof e.code === "number" && e.stdout) {
      return { exitCode: e.code, stdout: e.stdout, stderr: e.stderr ?? "" };
    }
    throw new SurfaceKaryaTransportError(
      e.killed ? "surface-karya CLI timed out" : `surface-karya CLI failed: ${e.message ?? String(err)}`,
    );
  }
};

function parseCliJson(stdout: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch {
    throw new SurfaceKaryaTransportError("surface-karya CLI returned malformed JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SurfaceKaryaTransportError("surface-karya CLI returned non-object JSON");
  }
  return parsed as Record<string, unknown>;
}

/** Verify an approved, cited document UI surface via surface-karya's public CLI contract. */
export async function verifyDocumentSurfaceWithKarya(
  packet: DocumentSurfacePacket,
  config: SurfaceKaryaConfig = {},
  runner: SurfaceKaryaCliRunner = defaultCliRunner,
): Promise<SurfaceVerificationReceipt> {
  validatePacket(packet, config);
  const block = (reason: string, score = 0): SurfaceVerificationReceipt => {
    const base = { documentId: packet.documentId.trim(), verified: false, repaired: false, score, passed: false, blockedReason: reason };
    return { ...base, receiptSha256: sealReceipt({ ...base, props: packet.props, hash: packet.contentHashSha256 }) };
  };
  if (!packet.approved) return block("DOCUMENT_NOT_APPROVED");
  if (packet.citationsCount < 1) return block("MISSING_CITATIONS");

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dca-sk-"));
  const payloadFile = path.join(tmpDir, "surface.json");
  try {
    await writeFile(payloadFile, JSON.stringify(buildSurfacePayload(packet)), "utf-8");
    const verifyRes = await runner(["verify", payloadFile], config);
    const data = parseCliJson(verifyRes.stdout);
    const passed = Boolean(data.passed);
    const score = Number(data.score ?? 0);

    if (!passed && config.allowRepair) {
      const repRes = await runner(["repair", payloadFile], config);
      const rep = parseCliJson(repRes.stdout);
      const repPassed = Boolean(rep.passed);
      const repScore = Number(rep.final_score ?? rep.score ?? 0);
      const base = {
        documentId: packet.documentId.trim(),
        verified: repPassed,
        repaired: true,
        score: repScore,
        passed: repPassed,
        ...(repPassed ? {} : { blockedReason: "REPAIR_FAILED" }),
      };
      return { ...base, receiptSha256: sealReceipt({ ...base, props: packet.props, hash: packet.contentHashSha256 }) };
    }

    if (!passed) return block("SURFACE_POLICY_FAILED", score);
    const base = { documentId: packet.documentId.trim(), verified: true, repaired: false, score, passed: true };
    return { ...base, receiptSha256: sealReceipt({ ...base, props: packet.props, hash: packet.contentHashSha256 }) };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

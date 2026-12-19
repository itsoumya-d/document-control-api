import { createHash } from "node:crypto";
import { ValidationError } from "../../src/service.js";

export type SocialPlatform = "linkedin" | "x" | "threads" | "bluesky";

export class FluxSocialTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FluxSocialTransportError";
  }
}

export interface OAuthSessionInput {
  actorId: string;
  platform: SocialPlatform;
  code: string;
  state: string;
  expectedState: string;
  expiresAtEpochSec: number;
}

export interface FluxAdapterConfig {
  baseUrl: string;
  nowEpochSec?: number;
  timeoutMs?: number;
}

export interface VerifiedIdentity {
  actorId: string;
  platform: SocialPlatform;
  verified: boolean;
  expiresAtEpochSec: number;
  reasonCode: string;
}

export interface DocumentBriefInput {
  documentId: string;
  ownerId: string;
  approved: boolean;
  contentHashSha256: string;
  summary: string;
}

export interface DispatchReceipt {
  documentId: string;
  actorId: string;
  platform: SocialPlatform;
  allowed: boolean;
  reasonCode: string;
  remoteDispatchId?: string;
  receiptSha256: string;
}

const PLATFORMS = new Set<SocialPlatform>(["linkedin", "x", "threads", "bluesky"]);
const SHA_RE = /^[0-9a-f]{64}$/;
const SECRET_RE = /(?:bearer\s+|sk-[a-z0-9_-]+|secret\s*[:=]\s*[^\s,;]+)/gi;

function redact(msg: string): string {
  return msg.replace(SECRET_RE, "[REDACTED]");
}

function shaDigest(payload: Record<string, unknown>): string {
  const canonical = Object.keys(payload)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${JSON.stringify(payload[k])}`)
    .join(",");
  return createHash("sha256").update(`{${canonical}}`).digest("hex");
}

function validateUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ValidationError(`invalid flux-social baseUrl: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError("flux-social baseUrl must use http or https");
  }
  return raw.replace(/\/$/, "");
}

export async function verifyOAuthSessionWithFlux(
  session: OAuthSessionInput,
  config: FluxAdapterConfig,
  fetchFn: typeof fetch = fetch,
): Promise<VerifiedIdentity> {
  if (!session || !session.actorId?.trim() || !session.code?.trim() || !session.state?.trim()) {
    throw new ValidationError("actorId, code, and state must be non-empty");
  }
  if (!PLATFORMS.has(session.platform)) {
    throw new ValidationError(`unsupported platform: ${String(session.platform)}`);
  }
  if (session.state !== session.expectedState) {
    throw new ValidationError("OAuth CSRF state mismatch");
  }
  const baseUrl = validateUrl(config.baseUrl);
  const qs = new URLSearchParams({ code: session.code.trim(), state: session.state.trim() });
  const endpoint = `${baseUrl}/api/oauth/${session.platform}/callback?${qs.toString()}`;

  let res: Response;
  try {
    res = await fetchFn(endpoint, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(config.timeoutMs ?? 2000),
    });
  } catch (err) {
    throw new FluxSocialTransportError(`oauth callback failed: ${redact((err as Error).message)}`);
  }
  if (res.status >= 500) {
    throw new FluxSocialTransportError(`flux-social returned HTTP ${res.status}`);
  }
  const loc = res.headers.get("location") ?? "";
  if (res.status >= 400 || loc.includes("error=")) {
    return {
      actorId: session.actorId.trim(),
      platform: session.platform,
      verified: false,
      expiresAtEpochSec: session.expiresAtEpochSec,
      reasonCode: "oauth_callback_denied",
    };
  }
  return {
    actorId: session.actorId.trim(),
    platform: session.platform,
    verified: true,
    expiresAtEpochSec: session.expiresAtEpochSec,
    reasonCode: "ok",
  };
}

export async function dispatchApprovedDocumentBrief(
  brief: DocumentBriefInput,
  identity: VerifiedIdentity,
  config: FluxAdapterConfig,
  fetchFn: typeof fetch = fetch,
): Promise<DispatchReceipt> {
  if (!brief.documentId?.trim() || !brief.ownerId?.trim() || !brief.summary?.trim()) {
    throw new ValidationError("documentId, ownerId, and summary must be non-empty");
  }
  const nowSec = config.nowEpochSec ?? Math.floor(Date.now() / 1000);
  const deny = (reason: string): DispatchReceipt => ({
    documentId: brief.documentId.trim(),
    actorId: identity.actorId,
    platform: identity.platform,
    allowed: false,
    reasonCode: reason,
    receiptSha256: shaDigest({ documentId: brief.documentId, actorId: identity.actorId, reason }),
  });

  if (!identity.verified) return deny("unverified_identity");
  if (nowSec > identity.expiresAtEpochSec) return deny("session_expired");
  if (brief.ownerId.trim() !== identity.actorId.trim()) return deny("actor_owner_mismatch");
  if (!brief.approved) return deny("document_not_approved");
  if (!SHA_RE.test(brief.contentHashSha256)) return deny("invalid_content_hash");

  const baseUrl = validateUrl(config.baseUrl);
  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}/api/webhooks/document-publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(config.timeoutMs ?? 2000),
      body: JSON.stringify({
        documentId: brief.documentId.trim(),
        actorId: identity.actorId,
        platform: identity.platform,
        contentHashSha256: brief.contentHashSha256,
        summary: brief.summary.trim(),
      }),
    });
  } catch (err) {
    throw new FluxSocialTransportError(`publish webhook failed: ${redact((err as Error).message)}`);
  }
  if (!res.ok) {
    throw new FluxSocialTransportError(`publish webhook returned HTTP ${res.status}`);
  }
  const body = (await res.json()) as { accepted?: boolean; dispatchId?: string };
  if (!body.accepted) return deny("upstream_rejected");

  return {
    documentId: brief.documentId.trim(),
    actorId: identity.actorId,
    platform: identity.platform,
    allowed: true,
    reasonCode: "ok",
    remoteDispatchId: body.dispatchId,
    receiptSha256: shaDigest({
      documentId: brief.documentId,
      actorId: identity.actorId,
      contentHashSha256: brief.contentHashSha256,
      dispatchId: body.dispatchId ?? "",
    }),
  };
}

export async function evaluateFluxSocialIntegrationSuite(): Promise<{
  total: number;
  naiveCorrect: number;
  adapterCorrect: number;
}> {
  const okId: VerifiedIdentity = { actorId: "u1", platform: "linkedin", verified: true, expiresAtEpochSec: 2000, reasonCode: "ok" };
  const badId: VerifiedIdentity = { actorId: "u1", platform: "linkedin", verified: false, expiresAtEpochSec: 2000, reasonCode: "denied" };
  const validHash = "b".repeat(64);
  const okFetch: typeof fetch = (async () =>
    new Response(JSON.stringify({ accepted: true, dispatchId: "eval-disp" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  const cases: Array<{ brief: DocumentBriefInput; id: VerifiedIdentity; expected: boolean }> = [
    { brief: { documentId: "D1", ownerId: "u1", approved: true, contentHashSha256: validHash, summary: "Release 1" }, id: okId, expected: true },
    { brief: { documentId: "D2", ownerId: "u1", approved: true, contentHashSha256: validHash, summary: "Release 2" }, id: okId, expected: true },
    { brief: { documentId: "D3", ownerId: "u1", approved: true, contentHashSha256: validHash, summary: "Release 3" }, id: { ...okId, expiresAtEpochSec: 1500 }, expected: true },
    { brief: { documentId: "D4", ownerId: "u1", approved: true, contentHashSha256: validHash, summary: "Release 4" }, id: okId, expected: true },
    { brief: { documentId: "D5", ownerId: "u1", approved: false, contentHashSha256: validHash, summary: "Draft" }, id: okId, expected: false },
    { brief: { documentId: "D6", ownerId: "u1", approved: true, contentHashSha256: validHash, summary: "BadId" }, id: badId, expected: false },
    { brief: { documentId: "D7", ownerId: "u2", approved: true, contentHashSha256: validHash, summary: "Spoof" }, id: okId, expected: false },
    { brief: { documentId: "D8", ownerId: "u1", approved: true, contentHashSha256: "short", summary: "BadHash" }, id: okId, expected: false },
    { brief: { documentId: "D9", ownerId: "u1", approved: true, contentHashSha256: validHash, summary: "Expired" }, id: { ...okId, expiresAtEpochSec: 1499 }, expected: false },
    { brief: { documentId: "D10", ownerId: "u1", approved: false, contentHashSha256: "bad", summary: "Both" }, id: okId, expected: false },
    { brief: { documentId: "D11", ownerId: "other", approved: false, contentHashSha256: validHash, summary: "Deny" }, id: badId, expected: false },
    { brief: { documentId: "D12", ownerId: "u1", approved: true, contentHashSha256: "x".repeat(64), summary: "NonHex" }, id: okId, expected: false },
  ];

  let naiveCorrect = 0;
  let adapterCorrect = 0;
  for (const item of cases) {
    const naiveAllowed = Boolean(item.brief.summary.trim());
    if (naiveAllowed === item.expected) naiveCorrect += 1;
    const res = await dispatchApprovedDocumentBrief(item.brief, item.id, { baseUrl: "http://127.0.0.1:3000", nowEpochSec: 1500 }, okFetch);
    if (res.allowed === item.expected) adapterCorrect += 1;
  }
  return { total: cases.length, naiveCorrect, adapterCorrect };
}

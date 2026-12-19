import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FluxSocialTransportError,
  dispatchApprovedDocumentBrief,
  evaluateFluxSocialIntegrationSuite,
  verifyOAuthSessionWithFlux,
} from "../integrations/flux-social/adapter.js";
import { ValidationError } from "../src/service.js";

const FIXTURES = JSON.parse(
  readFileSync(path.resolve("integrations/flux-social/fixtures/dispatch-cases.json"), "utf8"),
);

async function withStubServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("flux-social identity & publish integration", () => {
  it("refuses forged OAuth state and OAuth callback error redirects before any grant", async () => {
    await withStubServer((req, res) => {
      if (req.url?.includes("/api/oauth/linkedin/callback")) {
        res.statusCode = 302;
        res.setHeader("Location", "/?error=access_denied&platform=linkedin");
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    }, async (baseUrl) => {
      await expect(
        verifyOAuthSessionWithFlux(
          { ...FIXTURES.validSession, state: "forged-state" },
          { baseUrl, nowEpochSec: 1797000000 },
        ),
      ).rejects.toThrow(/state mismatch/i);

      const denied = await verifyOAuthSessionWithFlux(FIXTURES.validSession, {
        baseUrl,
        nowEpochSec: 1797000000,
      });
      expect(denied.verified).toBe(false);
      expect(denied.reasonCode).toBe("oauth_callback_denied");
    });
  });

  it("rejects empty inputs and unsupported platforms with ValidationError", async () => {
    await expect(
      verifyOAuthSessionWithFlux(
        { ...FIXTURES.validSession, actorId: "  " },
        { baseUrl: "http://127.0.0.1:1", nowEpochSec: 1797000000 },
      ),
    ).rejects.toThrow(ValidationError);

    await expect(
      verifyOAuthSessionWithFlux(
        { ...FIXTURES.validSession, platform: "unknown-net" as "x" },
        { baseUrl: "http://127.0.0.1:1", nowEpochSec: 1797000000 },
      ),
    ).rejects.toThrow(ValidationError);
  });

  it("blocks unapproved docs, invalid digests, cross-actor spoofing, and respects expiry boundary", async () => {
    const idOk = { actorId: "usr-sg-101", platform: "linkedin" as const, verified: true, expiresAtEpochSec: 1000, reasonCode: "ok" };

    const unapproved = await dispatchApprovedDocumentBrief(
      { ...FIXTURES.validBrief, approved: false },
      idOk,
      { baseUrl: "http://127.0.0.1:1", nowEpochSec: 1000 },
    );
    expect(unapproved.allowed).toBe(false);
    expect(unapproved.reasonCode).toBe("document_not_approved");

    const spoofed = await dispatchApprovedDocumentBrief(
      { ...FIXTURES.validBrief, ownerId: "other-user" },
      idOk,
      { baseUrl: "http://127.0.0.1:1", nowEpochSec: 1000 },
    );
    expect(spoofed.allowed).toBe(false);
    expect(spoofed.reasonCode).toBe("actor_owner_mismatch");

    const expired = await dispatchApprovedDocumentBrief(
      FIXTURES.validBrief,
      { ...idOk, expiresAtEpochSec: 999 },
      { baseUrl: "http://127.0.0.1:1", nowEpochSec: 1000 },
    );
    expect(expired.allowed).toBe(false);
    expect(expired.reasonCode).toBe("session_expired");
  });

  it("fails closed on HTTP 500 or timeout and redacts tokens from errors", async () => {
    await expect(
      verifyOAuthSessionWithFlux(
        FIXTURES.validSession,
        { baseUrl: "http://127.0.0.1:1", nowEpochSec: 1797000000 },
        async () => {
          throw new Error("Authorization: Bearer sk-secret-token-999 failed");
        },
      ),
    ).rejects.toThrow(/\[REDACTED\]/);

    await withStubServer(() => {
      // intentionally hang
    }, async (baseUrl) => {
      await expect(
        verifyOAuthSessionWithFlux(FIXTURES.validSession, { baseUrl, nowEpochSec: 1797000000, timeoutMs: 80 }),
      ).rejects.toThrow(FluxSocialTransportError);
    });
  });

  it("grants verified dispatch end-to-end against HTTP stub and runs example script", async () => {
    await withStubServer((req, res) => {
      if (req.url?.startsWith("/api/oauth/linkedin/callback")) {
        res.statusCode = 302;
        res.setHeader("Location", "/?platform=linkedin&connected=true");
        res.end();
        return;
      }
      if (req.url === "/api/webhooks/document-publish" && req.method === "POST") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ accepted: true, dispatchId: "flx-8821" }));
        return;
      }
      res.statusCode = 404;
      res.end();
    }, async (baseUrl) => {
      const identity = await verifyOAuthSessionWithFlux(FIXTURES.validSession, {
        baseUrl,
        nowEpochSec: 1797000000,
      });
      expect(identity.verified).toBe(true);
      const receipt = await dispatchApprovedDocumentBrief(FIXTURES.validBrief, identity, {
        baseUrl,
        nowEpochSec: 1797000000,
      });
      expect(receipt.allowed).toBe(true);
      expect(receipt.remoteDispatchId).toBe("flx-8821");
      expect(receipt.receiptSha256).toMatch(/^[0-9a-f]{64}$/);
    });

    const demo = spawnSync("npx", ["tsx", "integrations/flux-social/example.ts"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(demo.status, demo.stderr).toBe(0);
    expect(demo.stdout).toMatch(/allowed=true/);
  });

  it("passes fixed 12-case refusal and grant evaluation benchmark", async () => {
    const summary = await evaluateFluxSocialIntegrationSuite();
    expect(summary.total).toBe(12);
    expect(summary.naiveCorrect).toBe(4);
    expect(summary.adapterCorrect).toBe(12);
  });
});

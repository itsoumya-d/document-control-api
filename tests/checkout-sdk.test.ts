import { readFileSync } from "node:fs";
import { newDb } from "pg-mem";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { CheckoutRailError, CheckoutSessionSdk, evaluateCheckoutSdkSuite } from "../src/checkout-sdk.js";
import { Database } from "../src/db.js";
import { ValidationError } from "../src/service.js";

const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");

function testDatabase(): Database {
  const mem = newDb();
  mem.public.none(schema);
  const pool = new (mem.adapters.createPg().Pool)();
  return {
    async query(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows;
    },
    async close() { await pool.end(); },
  };
}

describe("cross-rail web2/web3 checkout session SDK", () => {
  it("1. Normal case: creates web2 card and web3 EVM checkout sessions via Fastify API", async () => {
    const app = buildApp(testDatabase(), "secret");
    const web2 = await app.inject({
      method: "POST",
      url: "/checkout/sessions",
      headers: { "x-api-key": "secret" },
      payload: { idempotencyKey: "k-web2-001", rail: "web2", method: "fiat_card", amountMinor: 2500, currency: "SGD" },
    });
    expect(web2.statusCode).toBe(201);
    expect(web2.json().settledMinor).toBe(2500);
    expect(web2.json().ledgerEntries).toEqual([2500, -2500]);

    const web3 = await app.inject({
      method: "POST",
      url: "/checkout/sessions",
      headers: { "x-api-key": "secret" },
      payload: {
        idempotencyKey: "k-web3-001",
        rail: "web3",
        method: "erc20_transfer",
        amountMinor: 1000000,
        currency: "USDC",
        chainId: 8453,
        payerAddress: "0x1111111111111111111111111111111111111111",
      },
    });
    expect(web3.statusCode).toBe(201);
    expect(web3.json().rail).toBe("web3");
    await app.close();
  });

  it("2. Empty input: rejects missing/blank idempotencyKey and zero currency", async () => {
    const sdk = new CheckoutSessionSdk();
    await expect(sdk.createSession({ idempotencyKey: "  ", rail: "web2", method: "fiat_card", amountMinor: 100, currency: "SGD" })).rejects.toThrow(ValidationError);
    await expect(sdk.createSession({ idempotencyKey: "k2", rail: "web2", method: "fiat_card", amountMinor: 100, currency: "" })).rejects.toThrow(/currency/);
  });

  it("3. Malformed input: rejects float amountMinor, invalid 0x address, unsupported chain, and idempotency conflict", async () => {
    const sdk = new CheckoutSessionSdk();
    await expect(sdk.createSession({ idempotencyKey: "k3a", rail: "web2", method: "fiat_card", amountMinor: 12.5, currency: "USD" })).rejects.toThrow(/integer/);
    await expect(sdk.createSession({ idempotencyKey: "k3b", rail: "web3", method: "erc20_transfer", amountMinor: 100, currency: "USDC", chainId: 8453, payerAddress: "0xbad" })).rejects.toThrow(/payerAddress/);
    await expect(sdk.createSession({ idempotencyKey: "k3c", rail: "web3", method: "erc20_transfer", amountMinor: 100, currency: "USDC", chainId: 999999, payerAddress: "0x1111111111111111111111111111111111111111" })).rejects.toThrow(/chainId/);

    await sdk.createSession({ idempotencyKey: "k-conflict", rail: "web2", method: "bank_transfer", amountMinor: 500, currency: "SGD" });
    await expect(sdk.createSession({ idempotencyKey: "k-conflict", rail: "web2", method: "bank_transfer", amountMinor: 900, currency: "SGD" })).rejects.toThrow(/conflict/i);
  });

  it("4. Boundary values: accepts amountMinor=1 and rejects 0 or key length > 128", async () => {
    const sdk = new CheckoutSessionSdk();
    const minOk = await sdk.createSession({ idempotencyKey: "a".repeat(128), rail: "web2", method: "fiat_card", amountMinor: 1, currency: "SGD" });
    expect(minOk.amountMinor).toBe(1);
    await expect(sdk.createSession({ idempotencyKey: "k4a", rail: "web2", method: "fiat_card", amountMinor: 0, currency: "SGD" })).rejects.toThrow(/amountMinor/);
    await expect(sdk.createSession({ idempotencyKey: "a".repeat(129), rail: "web2", method: "fiat_card", amountMinor: 1, currency: "SGD" })).rejects.toThrow(/idempotencyKey/);
  });

  it("5. Dependency failure: wraps quote provider timeout/failure in CheckoutRailError -> 502", async () => {
    const sdk = new CheckoutSessionSdk(async () => { throw new Error("RPC upstream timeout"); });
    await expect(sdk.createSession({ idempotencyKey: "k5", rail: "web3", method: "permit2_deposit", amountMinor: 500, currency: "USDC", chainId: 1, payerAddress: "0x2222222222222222222222222222222222222222" })).rejects.toThrow(CheckoutRailError);
  });

  it("6. Invariant & 12-case eval: idempotent replay keeps one digest, debits + credits = 0, eval hits 12/12", async () => {
    const sdk = new CheckoutSessionSdk();
    const first = await sdk.createSession({ idempotencyKey: "k6", rail: "web2", method: "fiat_card", amountMinor: 4200, currency: "SGD" });
    const replay = await sdk.createSession({ idempotencyKey: "k6", rail: "web2", method: "fiat_card", amountMinor: 4200, currency: "SGD" });
    expect(first.idempotentReplay).toBe(false);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.sessionDigest).toBe(first.sessionDigest);
    expect(first.ledgerEntries.reduce((a, b) => a + b, 0)).toBe(0);

    const report = await evaluateCheckoutSdkSuite();
    expect(report.baselinePassed).toBe(3);
    expect(report.guardedPassed).toBe(12);
    expect(report.totalCases).toBe(12);
  });
});

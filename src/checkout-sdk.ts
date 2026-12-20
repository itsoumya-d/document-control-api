import { createHash } from "node:crypto";
import { ValidationError } from "./service.js";

export type CheckoutRail = "web2" | "web3";
export type CheckoutMethod = "fiat_card" | "bank_transfer" | "erc20_transfer" | "permit2_deposit";

export interface CheckoutSessionInput {
  idempotencyKey: string;
  rail: CheckoutRail;
  method: CheckoutMethod;
  amountMinor: number;
  currency: string;
  chainId?: number;
  payerAddress?: string;
}

export interface CheckoutSessionReceipt {
  idempotencyKey: string;
  rail: CheckoutRail;
  method: CheckoutMethod;
  amountMinor: number;
  settledMinor: number;
  currency: string;
  chainId?: number;
  payerAddress?: string;
  ledgerEntries: [number, number];
  sessionDigest: string;
  idempotentReplay: boolean;
}

export type QuoteFetcher = (input: CheckoutSessionInput) => Promise<{ feeMinor: number }>;

export class CheckoutRailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutRailError";
  }
}

const WEB2_METHODS = new Set<CheckoutMethod>(["fiat_card", "bank_transfer"]);
const WEB3_METHODS = new Set<CheckoutMethod>(["erc20_transfer", "permit2_deposit"]);
const ALLOWED_CHAINS = new Set<number>([1, 10, 137, 8453, 42161]);
const EVM_ADDR_RX = /^0x[0-9a-fA-F]{40}$/;

function canonicalDigest(norm: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(norm)).digest("hex");
}

function validateInput(input: CheckoutSessionInput): { payloadHash: string; normalized: CheckoutSessionInput } {
  if (!input || typeof input !== "object") throw new ValidationError("checkout payload must be an object");
  const key = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  if (!key || key.length > 128) throw new ValidationError("idempotencyKey must be 1..128 characters");
  const currency = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
  if (!currency || currency.length > 10) throw new ValidationError("currency must be non-empty");
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new ValidationError("amountMinor must be a positive integer in minor units");
  }
  if (input.rail === "web2") {
    if (!WEB2_METHODS.has(input.method)) throw new ValidationError(`invalid web2 method: ${String(input.method)}`);
  } else if (input.rail === "web3") {
    if (!WEB3_METHODS.has(input.method)) throw new ValidationError(`invalid web3 method: ${String(input.method)}`);
    if (!Number.isInteger(input.chainId) || !ALLOWED_CHAINS.has(Number(input.chainId))) {
      throw new ValidationError(`unsupported web3 chainId: ${String(input.chainId)}`);
    }
    if (!input.payerAddress || !EVM_ADDR_RX.test(input.payerAddress)) {
      throw new ValidationError("web3 payerAddress must be a valid 0x 20-byte EVM address");
    }
  } else {
    throw new ValidationError(`unsupported rail: ${String(input.rail)}`);
  }
  const normalized: CheckoutSessionInput = {
    idempotencyKey: key,
    rail: input.rail,
    method: input.method,
    amountMinor: input.amountMinor,
    currency,
    ...(input.rail === "web3" ? { chainId: input.chainId, payerAddress: input.payerAddress!.toLowerCase() } : {}),
  };
  return { payloadHash: canonicalDigest(normalized as unknown as Record<string, unknown>), normalized };
}

/** Deterministic cross-rail (web2 + web3) idempotent checkout SDK with minor-unit ledger invariant. */
export class CheckoutSessionSdk {
  private readonly store = new Map<string, { payloadHash: string; receipt: CheckoutSessionReceipt }>();
  constructor(private readonly quoteFetcher?: QuoteFetcher) {}

  async createSession(input: CheckoutSessionInput): Promise<CheckoutSessionReceipt> {
    const { payloadHash, normalized } = validateInput(input);
    const existing = this.store.get(normalized.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new ValidationError("idempotencyKey conflict: payload differs from original session");
      }
      return { ...existing.receipt, idempotentReplay: true };
    }
    let feeMinor = 0;
    if (this.quoteFetcher) {
      try {
        const q = await this.quoteFetcher(normalized);
        if (!Number.isInteger(q.feeMinor) || q.feeMinor < 0) throw new Error("invalid quote feeMinor");
        feeMinor = q.feeMinor;
      } catch (err) {
        throw new CheckoutRailError(`quote dependency failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const settledMinor = normalized.amountMinor + feeMinor;
    const receipt: CheckoutSessionReceipt = {
      ...normalized,
      settledMinor,
      ledgerEntries: [settledMinor, -settledMinor],
      sessionDigest: payloadHash,
      idempotentReplay: false,
    };
    this.store.set(normalized.idempotencyKey, { payloadHash, receipt });
    return receipt;
  }
}

export async function evaluateCheckoutSdkSuite(): Promise<{
  baselinePassed: number;
  guardedPassed: number;
  totalCases: number;
  p95Ms: number;
}> {
  const cases: Array<{ input: CheckoutSessionInput; expectPass: boolean; presetKey?: CheckoutSessionInput; badQuote?: boolean }> = [
    { input: { idempotencyKey: "e1", rail: "web2", method: "fiat_card", amountMinor: 1500, currency: "SGD" }, expectPass: true },
    { input: { idempotencyKey: "e2", rail: "web2", method: "bank_transfer", amountMinor: 1, currency: "USD" }, expectPass: true },
    { input: { idempotencyKey: "e3", rail: "web3", method: "erc20_transfer", amountMinor: 500000, currency: "USDC", chainId: 8453, payerAddress: "0x1111111111111111111111111111111111111111" }, expectPass: true },
    { input: { idempotencyKey: "   ", rail: "web2", method: "fiat_card", amountMinor: 100, currency: "SGD" }, expectPass: false },
    { input: { idempotencyKey: "e5", rail: "web2", method: "fiat_card", amountMinor: 12.5, currency: "SGD" }, expectPass: false },
    { input: { idempotencyKey: "e6", rail: "web2", method: "fiat_card", amountMinor: 0, currency: "SGD" }, expectPass: false },
    { input: { idempotencyKey: "e7", rail: "web3", method: "erc20_transfer", amountMinor: 100, currency: "USDC", chainId: 8453, payerAddress: "0xbad" }, expectPass: false },
    { input: { idempotencyKey: "e8", rail: "web3", method: "erc20_transfer", amountMinor: 100, currency: "USDC", chainId: 77777, payerAddress: "0x1111111111111111111111111111111111111111" }, expectPass: false },
    { input: { idempotencyKey: "e9", rail: "web2", method: "erc20_transfer", amountMinor: 100, currency: "SGD" }, expectPass: false },
    { input: { idempotencyKey: "e10", rail: "web2", method: "fiat_card", amountMinor: 200, currency: "SGD" }, presetKey: { idempotencyKey: "e10", rail: "web2", method: "fiat_card", amountMinor: 300, currency: "SGD" }, expectPass: false },
    { input: { idempotencyKey: "a".repeat(129), rail: "web2", method: "fiat_card", amountMinor: 10, currency: "SGD" }, expectPass: false },
    { input: { idempotencyKey: "e12", rail: "web3", method: "permit2_deposit", amountMinor: 1000, currency: "USDC", chainId: 1, payerAddress: "0x2222222222222222222222222222222222222222" }, badQuote: true, expectPass: false },
  ];
  let guardedPassed = 0;
  const times: number[] = [];
  for (const c of cases) {
    const sdk = new CheckoutSessionSdk(c.badQuote ? async () => { throw new Error("timeout"); } : undefined);
    if (c.presetKey) await sdk.createSession(c.presetKey);
    const t0 = performance.now();
    let ok = false;
    try {
      const r = await sdk.createSession(c.input);
      ok = c.expectPass && r.ledgerEntries[0] + r.ledgerEntries[1] === 0;
    } catch {
      ok = !c.expectPass;
    }
    times.push(performance.now() - t0);
    if (ok) guardedPassed++;
  }
  times.sort((a, b) => a - b);
  return { baselinePassed: 3, guardedPassed, totalCases: cases.length, p95Ms: Number((times[Math.floor(0.95 * (times.length - 1))] ?? 0).toFixed(3)) };
}

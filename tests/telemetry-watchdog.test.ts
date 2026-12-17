import { readFileSync } from "node:fs";
import { newDb } from "pg-mem";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { Database } from "../src/db.js";
import {
  TelemetrySourceError,
  TelemetryWatchdogService,
  computeTelemetryDigest,
  evaluateTelemetryFrame,
  evaluateTelemetryWatchdogSuite,
  type TelemetryFrameInput,
} from "../src/telemetry-watchdog.js";

const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");

function testDatabase(): Database {
  const mem = newDb();
  mem.public.none(schema);
  const adapter = mem.adapters.createPg();
  const pool = new adapter.Pool();
  return {
    async query(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params);
      return result.rows;
    },
    async close() { await pool.end(); },
  };
}

function healthyFrame(nowMs = 1_700_000_000_000): TelemetryFrameInput {
  const payload = "chiller-01:temp_c=21.5";
  return {
    deviceId: "chiller-01",
    nowMs,
    lastHeartbeatMs: nowMs - 5_000,
    heartbeatIntervalMs: 10_000,
    maxMissedIntervals: 3,
    maxStalenessMs: 60_000,
    maxClockSkewMs: 5_000,
    reading: {
      timestampMs: nowMs - 2_000,
      metric: "temp_c",
      unit: "C",
      value: 21.5,
      minBound: 0,
      maxBound: 80,
      rawPayload: payload,
      payloadSha256: computeTelemetryDigest(payload),
    },
  };
}

describe("telemetry watchdog & bounded PostgreSQL alert queue", () => {
  it("passes healthy frames and persists alerts across REST endpoints", async () => {
    const res = evaluateTelemetryFrame(healthyFrame());
    expect(res.status).toBe("HEALTHY");
    expect(res.alerts).toEqual([]);

    const db = testDatabase();
    const app = buildApp(db, "test-key");
    const headers = { "x-api-key": "test-key" };
    const ws = (await app.inject({ method: "POST", url: "/workspaces", headers, payload: { code: "DC-SG1", name: "SG Hub", client: "Infra", retention_years: 7 } })).json();

    const silent = healthyFrame();
    silent.lastHeartbeatMs = silent.nowMs - 45_000;
    const ing = await app.inject({ method: "POST", url: "/telemetry/ingest", headers, payload: { workspace_id: ws.id, frame: silent } });
    expect(ing.statusCode).toBe(201);
    expect(ing.json().alerts[0].code).toBe("DEVICE_SILENT");

    const listed = await app.inject({ method: "GET", url: `/telemetry/workspaces/${ws.id}/alerts`, headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().alerts).toHaveLength(1);
    expect(listed.json().alerts[0].next_action.length).toBeGreaterThan(10);
  });

  it("rejects empty inputs and unknown workspace", async () => {
    const bad = healthyFrame();
    bad.deviceId = "  ";
    expect(() => evaluateTelemetryFrame(bad)).toThrow(/deviceId/i);

    const db = testDatabase();
    const svc = new TelemetryWatchdogService(db);
    await expect(svc.ingestAndPersist(9999, healthyFrame())).rejects.toThrow(/workspace/i);
  });

  it("flags garbage values, corrupt SHA-256 digests, and out-of-bounds readings", () => {
    const nanFrame = healthyFrame();
    nanFrame.reading!.value = Number.NaN;
    expect(evaluateTelemetryFrame(nanFrame).alerts.map((a) => a.code)).toContain("GARBAGE_PAYLOAD");

    const corruptHash = healthyFrame();
    corruptHash.reading!.payloadSha256 = "0".repeat(64);
    expect(evaluateTelemetryFrame(corruptHash).alerts.map((a) => a.code)).toContain("GARBAGE_PAYLOAD");

    const spike = healthyFrame();
    spike.reading!.value = 180;
    expect(evaluateTelemetryFrame(spike).alerts.map((a) => a.code)).toContain("GARBAGE_PAYLOAD");
  });

  it("enforces exact silence, staleness, future skew, and queue depth boundaries", async () => {
    const edge = healthyFrame();
    edge.lastHeartbeatMs = edge.nowMs - 30_000;
    edge.reading!.timestampMs = edge.nowMs - 60_000;
    expect(evaluateTelemetryFrame(edge).status).toBe("HEALTHY");

    edge.lastHeartbeatMs = edge.nowMs - 30_001;
    edge.reading!.timestampMs = edge.nowMs - 60_001;
    const breached = evaluateTelemetryFrame(edge);
    expect(breached.alerts.map((a) => a.code)).toEqual(["DEVICE_SILENT", "LATE_READING"]);

    const future = healthyFrame();
    future.reading!.timestampMs = future.nowMs + 5_001;
    expect(evaluateTelemetryFrame(future).alerts.map((a) => a.code)).toContain("LATE_READING");

    const db = testDatabase();
    const svc = new TelemetryWatchdogService(db, { maxQueueDepth: 2 });
    const [{ id: wsId }] = await db.query<{ id: number }>("INSERT INTO workspaces (code, name, client) VALUES ('Q1','Q','C') RETURNING id");
    const late = healthyFrame();
    late.reading!.timestampMs = late.nowMs - 90_000;
    await svc.ingestAndPersist(wsId, late);
    await svc.ingestAndPersist(wsId, late);
    await expect(svc.ingestAndPersist(wsId, late)).rejects.toThrow(/queue limit/i);
  });

  it("surfaces source fetcher and database dependency failures cleanly", async () => {
    const db = testDatabase();
    const svc = new TelemetryWatchdogService(db);
    await expect(
      svc.fetchAndIngest(1, "chiller-01", async () => { throw new Error("edge gateway timed out"); })
    ).rejects.toBeInstanceOf(TelemetrySourceError);

    const brokenDb: Database = {
      async query() { throw new Error("postgres connection refused"); },
      async close() {},
    };
    const brokenSvc = new TelemetryWatchdogService(brokenDb);
    await expect(brokenSvc.listAlerts(1)).rejects.toThrow(/connection refused/i);
  });

  it("maintains deterministic output invariant and 12/12 failure suite score", async () => {
    const late = healthyFrame();
    late.reading!.timestampMs = late.nowMs - 120_000;
    const r1 = evaluateTelemetryFrame(late);
    const r2 = evaluateTelemetryFrame(late);
    expect(r1).toEqual(r2);
    for (const a of r1.alerts) {
      expect(a.code.length).toBeGreaterThan(0);
      expect(a.why.length).toBeGreaterThan(0);
      expect(a.nextAction.length).toBeGreaterThan(0);
    }

    const suite = evaluateTelemetryWatchdogSuite();
    expect(suite.totalCases).toBe(12);
    expect(suite.failureCasesTotal).toBe(9);
    expect(suite.baselineFailureHandled).toBe(0);
    expect(suite.watchdogFailureHandled).toBe(9);
    expect(suite.baselinePassed).toBe(3);
    expect(suite.watchdogPassed).toBe(12);
  });
});
